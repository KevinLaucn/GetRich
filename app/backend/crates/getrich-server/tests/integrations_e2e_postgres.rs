use axum::{
    Json, Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::{
    integration_settings::{IntegrationSettingsStore, VaultwardenWrite},
    pool::open_url_pool,
};
use getrich_server::{
    auth::AccountSessionStore,
    config::{AppConfig, MailProviderMode, RuntimeMode},
    integration_settings::IntegrationAdministration,
    routes::build_router,
    state::{AppState, build_agent_subsystems},
};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokio::sync::Mutex;
use tower::ServiceExt;
use url::Url;

const HOST: &str = "desk.example.test";
const ORIGIN: &str = "https://desk.example.test";

async fn req_json(
    app: &Router,
    method: &str,
    path: &str,
    cookie: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN);
    if let Some(c) = cookie {
        builder = builder.header(header::COOKIE, c);
    }
    let payload = if let Some(b) = body {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
        Body::from(b.to_string())
    } else {
        Body::empty()
    };
    let res = app
        .clone()
        .oneshot(builder.body(payload).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, headers, json)
}

async fn req_get_raw(app: &Router, path: &str, cookie: Option<&str>) -> (StatusCode, HeaderMap) {
    let mut builder = Request::builder()
        .method("GET")
        .uri(path)
        .header(header::HOST, HOST);
    if let Some(c) = cookie {
        builder = builder.header(header::COOKIE, c);
    }
    let res = app
        .clone()
        .oneshot(builder.body(Body::empty()).unwrap())
        .await
        .unwrap();
    (res.status(), res.headers().clone())
}

#[derive(Default)]
struct MockCounters {
    gt_rate_limit: AtomicBool,
    gt_calls: AtomicUsize,
    lwa_calls: AtomicUsize,
    ups_missing_amount: AtomicBool,
    ups_rate_calls: AtomicUsize,
    fedex_oauth_calls: AtomicUsize,
    fedex_last_quote: Mutex<Option<Value>>,
    fedex_quote_barrier: Mutex<Option<Arc<tokio::sync::Barrier>>>,
    fedex_blocked_quotes: AtomicUsize,
    etsy_refresh_calls: AtomicUsize,
    etsy_refresh_rate_limited: AtomicBool,
    medusa_store_calls: AtomicUsize,
    ads_profiles_unavailable: AtomicBool,
}

#[test]
#[ignore = "requires isolated PostgreSQL fixture"]
fn translate_commerce_and_shipping_e2e_postgres() {
    // Debug builds lay out this long E2E async state machine with a large
    // unoptimized frame that can exceed Linux's default 2 MiB test stack.
    let handle = std::thread::Builder::new()
        .name("integrations_e2e_postgres".to_owned())
        .stack_size(16 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_stack_size(16 * 1024 * 1024)
                .enable_all()
                .build()
                .unwrap()
                .block_on(Box::pin(
                    translate_commerce_and_shipping_e2e_postgres_inner(),
                ));
        })
        .unwrap();
    if let Err(payload) = handle.join() {
        std::panic::resume_unwind(payload);
    }
}

async fn translate_commerce_and_shipping_e2e_postgres_inner() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL"))
        .expect("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL");
    let pool = open_url_pool(&db_url, 4).await.unwrap();

    let counters = Arc::new(MockCounters::default());
    let mc = Arc::clone(&counters);
    let mock_router = Router::new()
        // Google Translate v2
        .route(
            "/language/translate/v2",
            post({
                let mc = Arc::clone(&mc);
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let mc = Arc::clone(&mc);
                    async move {
                        mc.gt_calls.fetch_add(1, Ordering::SeqCst);
                        let key = headers.get("x-goog-api-key").and_then(|v| v.to_str().ok()).unwrap_or("");
                        if key != "valid-gt-key-1234" {
                            return (
                                StatusCode::BAD_REQUEST,
                                Json(json!({"error": {"errors": [{"reason": "keyInvalid"}]}})),
                            );
                        }
                        if mc.gt_rate_limit.load(Ordering::SeqCst) {
                            return (
                                StatusCode::TOO_MANY_REQUESTS,
                                Json(json!({"error": {"message": "Daily Limit Exceeded", "errors": [{"reason": "dailyLimitExceeded"}]}})),
                            );
                        }
                        let q = body["q"].as_array().cloned().unwrap_or_default();
                        let translations: Vec<Value> = q
                            .iter()
                            .map(|seg| json!({
                                "translatedText": format!("译文:{}", seg.as_str().unwrap_or("")),
                                "detectedSourceLanguage": "en"
                            }))
                            .collect();
                        (StatusCode::OK, Json(json!({"data": {"translations": translations}})))
                    }
                }
            }),
        )
        // Amazon LWA Token
        .route(
            "/auth/o2/token",
            post({
                let mc = Arc::clone(&mc);
                move |body: String| {
                let mc = Arc::clone(&mc);
                async move {
                mc.lwa_calls.fetch_add(1, Ordering::SeqCst);
                if body.contains("sp-secret-rejected") && body.contains("sp-refresh-jp") {
                    return (StatusCode::UNAUTHORIZED, Json(json!({"error":"invalid_client"})));
                }
                if body.contains("sp-refresh-au") {
                    return (StatusCode::OK, Json(json!({"access_token":"lwa-access-au"})));
                }
                if body.contains("grant_type=authorization_code") {
                    return (
                        StatusCode::OK,
                        Json(json!({"access_token": "lwa-ads-access", "refresh_token": "lwa-ads-refresh"})),
                    );
                }
                if body.contains("sp-refresh-jp") {
                    return (StatusCode::OK, Json(json!({"access_token": "lwa-access-jp"})));
                }
                if body.contains("sp-refresh-ok") || body.contains("lwa-ads-refresh") {
                    return (StatusCode::OK, Json(json!({"access_token": "lwa-access-ok"})));
                }
                (StatusCode::UNAUTHORIZED, Json(json!({"error": "invalid_client"})))
                }
                }
            }),
        )
        // Amazon SP-API
        .route(
            "/sellers/v1/marketplaceParticipations",
            get(|headers: HeaderMap| async move {
                let token = headers.get("x-amz-access-token").and_then(|v| v.to_str().ok()).unwrap_or("");
                if token == "lwa-access-au" {
                    return (StatusCode::OK, Json(json!({"payload":[
                        {"marketplace":{"id":"A1VC38T7YXB528","name":"Amazon.co.jp","countryCode":"JP","defaultCurrencyCode":"JPY"},"participation":{"isParticipating":true}},
                        {"marketplace":{"id":"A39IBJ37TRP1C6","name":"Amazon.com.au","countryCode":"AU","defaultCurrencyCode":"AUD"},"participation":{"isParticipating":true}}
                    ]})));
                }
                if token == "lwa-access-jp" {
                    return (StatusCode::OK, Json(json!({
                        "payload": [
                            {"marketplace":{"id":"A39IBJ37TRP1C6","name":"Amazon.com.au","countryCode":"AU","defaultCurrencyCode":"AUD"},"participation":{"isParticipating":false}},
                            {"marketplace":{"id":"A1VC38T7YXB528","name":"Amazon.co.jp","countryCode":"JP","defaultCurrencyCode":"JPY"},"participation":{"isParticipating":true}}
                        ]
                    })));
                }
                if token != "lwa-access-ok" {
                    return (StatusCode::UNAUTHORIZED, Json(json!({})));
                }
                (
                    StatusCode::OK,
                    Json(json!({
                        "payload": [{
                            "marketplace": {
                                "id": "ATVPDKIKX0DER",
                                "name": "Amazon.com",
                                "countryCode": "US",
                                "defaultCurrencyCode": "USD"
                            },
                            "participation": {"isParticipating": true}
                        }]
                    })),
                )
            }),
        )
        // Amazon Ads
        .route(
            "/v2/profiles",
            get({
                let mc = Arc::clone(&mc);
                move || {
                    let mc = Arc::clone(&mc);
                    async move {
                        if mc.ads_profiles_unavailable.load(Ordering::SeqCst) {
                            return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
                        }
                        (StatusCode::OK, Json(json!([{
                            "profileId": 99887766,
                            "countryCode": "US",
                            "currencyCode": "USD",
                            "accountInfo": {"name": "GetRich Brand Ads", "type": "seller"}
                        }])))
                    }
                }
            }),
        )
        // Etsy OAuth Token
        .route(
            "/v3/public/oauth/token",
            post({
                let mc = Arc::clone(&mc);
                move |body: String| {
                    let mc = Arc::clone(&mc);
                    async move {
                        if body.contains("grant_type=refresh_token") {
                            mc.etsy_refresh_calls.fetch_add(1, Ordering::SeqCst);
                            if mc.etsy_refresh_rate_limited.load(Ordering::SeqCst) {
                                return (StatusCode::TOO_MANY_REQUESTS, Json(json!({})));
                            }
                            return (
                                StatusCode::OK,
                                Json(json!({
                                    "access_token": "12345.etsy-access-refreshed",
                                    "refresh_token": "12345.etsy-refresh-2",
                                    "expires_in": 3600
                                })),
                            );
                        }
                        if !body.contains("code_verifier=") {
                            return (StatusCode::BAD_REQUEST, Json(json!({"error": "invalid_request"})));
                        }
                        (
                            StatusCode::OK,
                            Json(json!({
                                "access_token": "12345.etsy-access-1",
                                "refresh_token": "12345.etsy-refresh-1",
                                "scope": "shops_r listings_w",
                                "expires_in": 60
                            })),
                        )
                    }
                }
            }),
        )
        .route(
            "/v3/application/users/12345/shops",
            get(|headers: HeaderMap| async move {
                if headers.get("x-api-key").and_then(|value| value.to_str().ok()) != Some("etsy-key-001:etsy-shared-fixture")
                    || headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()).is_none_or(|header| !header.starts_with("Bearer 12345.etsy-access-"))
                {
                    return (StatusCode::FORBIDDEN, Json(json!({})));
                }
                (StatusCode::OK, Json(json!({
                    "results": [{
                        "shop_id": 777001,
                        "shop_name": "GetRichCraftShop",
                        "currency_code": "USD",
                        "url": "https://www.etsy.com/shop/GetRichCraftShop"
                    }]
                })))
            }),
        )
        // Medusa v2 Admin
        .route(
            "/admin/stores",
            get({
                let mc = Arc::clone(&mc);
                move |headers: HeaderMap| {
                    let mc = Arc::clone(&mc);
                    async move {
                mc.medusa_store_calls.fetch_add(1, Ordering::SeqCst);
                let expected = format!("Basic {}", STANDARD.encode("sk_medusa_valid:"));
                if headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) != Some(&expected) {
                    return (StatusCode::UNAUTHORIZED, Json(json!({})));
                }
                (
                    StatusCode::OK,
                    Json(json!({
                        "stores": [{"id": "store_01", "name": "GetRich Store", "default_currency_code": "usd"}]
                    })),
                )
                    }
                }
            }),
        )
        // FedEx
        .route(
            "/oauth/token",
            post({
                let mc = Arc::clone(&mc);
                move || {
                    let mc = Arc::clone(&mc);
                    async move {
                        mc.fedex_oauth_calls.fetch_add(1, Ordering::SeqCst);
                        Json(json!({"access_token": "fedex-tok-1", "expires_in": 3600}))
                    }
                }
            }),
        )
        .route(
            "/rate/v1/rates/quotes",
            post({
                let mc = Arc::clone(&mc);
                move |Json(body): Json<Value>| {
                    let mc = Arc::clone(&mc);
                    async move {
                        *mc.fedex_last_quote.lock().await = Some(body);
                        let barrier = mc.fedex_quote_barrier.lock().await.clone();
                        if let Some(barrier) = barrier {
                            mc.fedex_blocked_quotes.fetch_add(1, Ordering::SeqCst);
                            barrier.wait().await;
                        }
                        Json(json!({
                    "output": {
                        "rateReplyDetails": [{
                            "serviceType": "INTERNATIONAL_PRIORITY",
                            "serviceName": "FedEx International Priority",
                            "ratedShipmentDetails": [{
                                "rateType": "PREFERRED",
                                "currency": "USD",
                                "totalNetCharge": 58.25,
                                "totalBaseCharge": 50.00
                            }],
                            "commit": {
                                "dateDetail": {"dayFormat": "2026-12-23T10:30:00"},
                                "transitDays": {"description": "3"}
                            }
                        }]
                    }
                }))
                    }
                }
            }),
        )
        // UPS
        .route(
            "/security/v1/oauth/token",
            post(|| async move { Json(json!({"access_token": "ups-tok-1", "expires_in": 3600})) }),
        )
        .route(
            "/api/rating/v2409/Shop",
            post({
                let mc = Arc::clone(&mc);
                move || {
                    let mc = Arc::clone(&mc);
                    async move {
                        mc.ups_rate_calls.fetch_add(1, Ordering::SeqCst);
                        if mc.ups_missing_amount.load(Ordering::SeqCst) {
                            return Json(json!({
                                "RateResponse": {
                                    "RatedShipment": [{
                                        "Service": {"Code": "65"},
                                        "TotalCharges": {"CurrencyCode": "USD"}
                                    }]
                                }
                            }));
                        }
                        Json(json!({
                            "RateResponse": {
                                "RatedShipment": [{
                                    "Service": {"Code": "65"},
                                    "NegotiatedRateCharges": {"TotalCharge": {"CurrencyCode": "USD", "MonetaryValue": "49.10"}},
                                    "TotalCharges": {"CurrencyCode": "USD", "MonetaryValue": "75.00"}
                                }]
                            }
                        }))
                    }
                }
            }),
        )
        // YunTu
        .route(
            "/openapi/oauth2/token",
            post(|| async move { Json(json!({"accessToken": "yuntu-tok-1", "expiresIn": 3600})) }),
        )
        .route(
            "/v1/price-trial/get",
            get(|| async move {
                Json(json!({
                    "success": true,
                    "result": [
                        {
                            "product_code": "BKPHR",
                            "product_name": "云途专线挂号",
                            "price_name": "标准价",
                            "price_type": "STANDARD",
                            "origin": "SZX",
                            "currency": "RMB",
                            "fee_name": "E1",
                            "calculate_amount": 85.5,
                            "interval_day": "7-12"
                        },
                        {
                            "product_code": "BKPHR",
                            "product_name": "云途专线挂号",
                            "price_name": "标准价",
                            "price_type": "STANDARD",
                            "origin": "SZX",
                            "currency": "RMB",
                            "fee_name": "E2",
                            "calculate_amount": 12.0,
                            "interval_day": "7-12"
                        }
                    ]
                }))
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock = format!("http://{}", listener.local_addr().unwrap());
    let mock_task = tokio::spawn(async move { axum::serve(listener, mock_router).await.unwrap() });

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
    let session_cookie = sessions.cookie_header(&token, 600);
    let session_cookie = session_cookie.split(';').next().unwrap().to_owned();
    let cookie = Some(session_cookie.as_str());
    // A separately authenticated session for the same administrator is not the
    // browser session that initiated OAuth and must never consume its intent.
    let (other_token, _) = sessions.authenticate(email, password, None).await.unwrap();
    let other_session_cookie = sessions.cookie_header(&other_token, 600);
    let other_session_cookie = other_session_cookie.split(';').next().unwrap().to_owned();
    assert_ne!(session_cookie, other_session_cookie);

    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let store = IntegrationSettingsStore::new(pool.clone(), crypto.clone());
    let mut admin = IntegrationAdministration::new(store, false, false, false)
        .await
        .unwrap();
    admin.google_translate_origin_override = Some(mock.clone());
    admin.amazon_lwa_origin_override = Some(mock.clone());
    admin.amazon_sp_origin_override = Some(mock.clone());
    admin.amazon_ads_origin_override = Some(mock.clone());
    admin.etsy_connect_origin_override = Some(mock.clone());
    admin.etsy_api_origin_override = Some(mock.clone());
    admin.medusa_origin_override = Some(mock.clone());
    admin.fedex_origin_override = Some(mock.clone());
    admin.ups_origin_override = Some(mock.clone());
    admin.yuntu_origin_override = Some(mock.clone());

    let (codex, codex_enabled, agent_runtime) =
        build_agent_subsystems(&std::env::temp_dir().join("getrich-test-codex"), false);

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
        webdav: Arc::new(getrich_server::webdav_dav::WebDavRuntime::disabled()),
    });
    let app = build_router(state.clone());
    // Do not request a real QR from a fixture. Validate the administrative boundary
    // and that a forged confirmation cannot introduce a credential.
    let wechat = "/api/account/integrations/wechat-bot";
    assert_eq!(
        req_json(&app, "GET", wechat, None, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (st, headers, status) = req_json(&app, "GET", wechat, cookie, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(status["accounts"], json!([]));
    assert_eq!(status["enabled"], false);
    let unknown = uuid::Uuid::new_v4();
    for (body, expected) in [
        (json!({"connectionId":unknown}), StatusCode::BAD_REQUEST),
        (
            json!({"displayName":"other","connectionId":unknown,"revision":status["revision"]}),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({"connectionId":unknown,"revision":status["revision"]}),
            StatusCode::CONFLICT,
        ),
    ] {
        let (st, _, _) =
            req_json(&app, "POST", &format!("{wechat}/bind"), cookie, Some(body)).await;
        assert_eq!(st, expected);
    }
    let (st, _, _) = req_json(
        &app,
        "POST",
        &format!("{wechat}/bind/poll"),
        cookie,
        Some(json!({"id":uuid::Uuid::new_v4(),"confirm":true})),
    )
    .await;
    assert_eq!(st, StatusCode::GONE);
    let (st, _, _) = req_json(
        &app,
        "POST",
        &format!("{wechat}/bind"),
        cookie,
        Some(json!({"displayName":" ","botToken":"forged"})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    // Optional password service is absent initially, and saving a disabled
    // configuration cannot contact a deliberately nonexistent external host.
    let vault_path = "/api/account/integrations/vaultwarden";
    let (status, _, default) = req_json(&app, "GET", vault_path, cookie, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(default["enabled"], false);
    assert!(default["origin"].is_null());
    let (status, _, _) = req_json(&app, "GET", vault_path, None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, saved) = req_json(
        &app,
        "PUT",
        vault_path,
        cookie,
        Some(json!({
            "origin":"https://vault.example.invalid","enabled":false,"revision":null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["enabled"], false);
    assert!(saved["verifiedVersion"].is_null());
    let (status, _, _) = req_json(
        &app,
        "PUT",
        vault_path,
        cookie,
        Some(json!({
            "origin":"https://vault.example.invalid","enabled":false,"revision":null
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _, _) = req_json(
        &app,
        "POST",
        "/api/account/integrations/vaultwarden/test",
        cookie,
        Some(json!({
            "origin":"https://127.0.0.1"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = req_json(
        &app,
        "PUT",
        vault_path,
        cookie,
        Some(json!({
            "origin":"https://127.0.0.1","enabled":true,"revision":saved["revision"]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, _, retained) = req_json(&app, "GET", vault_path, cookie, None).await;
    assert_eq!(retained, saved);
    let (status, _, prefix_saved) = req_json(
        &app, "PUT", vault_path, cookie,
        Some(json!({"origin":"https://vault.example.invalid/vault/","enabled":false,"revision":saved["revision"]})),
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        prefix_saved["origin"],
        "https://vault.example.invalid/vault"
    );
    for bad in [
        "https://vault.example.invalid/vault/../api",
        "https://vault.example.invalid/%76ault",
        "https://vault.example.invalid/vault?x=1",
    ] {
        let (status, _, _) = req_json(
            &app,
            "POST",
            "/api/account/integrations/vaultwarden/test",
            cookie,
            Some(json!({"origin":bad})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    // Simulated already-verified committed metadata, used only to assert the
    // session compatibility contract. No real credentials or provider calls.
    let vault = &state.integrations.as_ref().unwrap().vaultwarden_origin;
    vault.send_replace(Some("https://vault.example.test".into()));
    let (_, _, legacy_session) = req_json(&app, "GET", "/api/account/session", cookie, None).await;
    assert!(legacy_session.get("vaultwardenOrigin").is_none());
    async fn opted_in_session(app: &Router, cookie: &str) -> Value {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("GET")
                    .uri("/api/account/session")
                    .header(header::HOST, HOST)
                    .header(header::ORIGIN, ORIGIN)
                    .header(header::COOKIE, cookie)
                    .header("x-getrich-vaultwarden", "1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
    }
    assert_eq!(
        opted_in_session(&app, session_cookie.as_str()).await["vaultwardenOrigin"],
        "https://vault.example.test"
    );
    vault.send_replace(Some("https://vault.example.test/vault".into()));
    assert_eq!(
        opted_in_session(&app, session_cookie.as_str()).await["vaultwardenOrigin"],
        "https://vault.example.test/vault"
    );

    // Even a restored local test address in an otherwise healthy production
    // session cannot become active without the local build and exact runtime.
    vault.send_replace(Some("http://127.0.0.1:8222".into()));
    assert!(
        opted_in_session(&app, session_cookie.as_str())
            .await
            .get("vaultwardenOrigin")
            .is_none()
    );
    vault.send_replace(None);
    // Synthetic credentials only. Seed the result of browser verification to
    // exercise the real encrypted store, admin HTTP route and one-use release.
    let admin = state.integrations.as_ref().unwrap();
    let prior = uuid::Uuid::parse_str(prefix_saved["revision"].as_str().unwrap()).unwrap();
    let fixture_url = "https://vault.example.invalid/vault";
    let fixture_email = "vault-fixture@example.test";
    let fixture_password = "synthetic-vault-password-not-real";
    let rev = admin
        .store
        .write_vaultwarden(VaultwardenWrite {
            expected: Some(prior),
            origin: fixture_url,
            enabled: true,
            verified_version: Some("1.38.0"),
            owner: email,
            vault_email: Some(fixture_email),
            master_password: Some(fixture_password),
            pin: None,
        })
        .await
        .unwrap()
        .unwrap();
    let sealed: String = sqlx::query_scalar(
        "SELECT encrypted_master_password FROM facai.vaultwarden_connection WHERE singleton",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!sealed.contains(fixture_password));
    assert!(
        admin
            .store
            .read_vaultwarden_password(rev, "other@example.test", fixture_url)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        admin
            .store
            .read_vaultwarden_password(rev, email, "https://other.example.invalid")
            .await
            .unwrap()
            .is_none()
    );
    let (_, _, public) = req_json(&app, "GET", vault_path, cookie, None).await;
    assert_eq!(public["hasPassword"], true);
    assert_eq!(public["vaultEmail"], fixture_email);
    assert!(!public.to_string().contains(fixture_password));
    async fn unlock(
        app: &Router,
        cookie: Option<&str>,
        origin: &str,
        header_enabled: bool,
        body: Value,
    ) -> (StatusCode, HeaderMap, Value) {
        let mut builder = Request::builder()
            .method("POST")
            .uri("/api/account/integrations/vaultwarden/unlock")
            .header(header::HOST, HOST)
            .header(header::ORIGIN, origin)
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(c) = cookie {
            builder = builder.header(header::COOKIE, c);
        }
        if header_enabled {
            builder = builder.header("x-getrich-vault-unlock", "1");
        }
        let response = app
            .clone()
            .oneshot(builder.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let json =
            serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        (status, headers, json)
    }
    assert_eq!(
        unlock(
            &app,
            None,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":null})
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        unlock(
            &app,
            cookie,
            "https://untrusted.example.test",
            true,
            json!({"origin":fixture_url,"challenge":null})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        unlock(
            &app,
            cookie,
            ORIGIN,
            false,
            json!({"origin":fixture_url,"challenge":null})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (status, headers, challenge) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert!(challenge.get("masterPassword").is_none());
    assert_eq!(
        unlock(
            &app,
            cookie,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":challenge["challenge"]})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let denied = unlock(&app, cookie, ORIGIN, true, json!({"origin":fixture_url,"challenge":challenge["challenge"],"accountPassword":"wrong-password"})).await;
    assert_eq!(denied.0, StatusCode::FORBIDDEN);
    assert!(denied.2.get("masterPassword").is_none());
    let redemption =
        json!({"origin":fixture_url,"challenge":challenge["challenge"],"accountPassword":password});
    let (status, headers, secret) = unlock(&app, cookie, ORIGIN, true, redemption.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(secret["masterPassword"], fixture_password);
    assert_eq!(secret["email"], fixture_email);
    let audit: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT actor,provider,outcome FROM facai.credential_access_audit ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert!(
        audit
            .iter()
            .any(|row| row.0 == email && row.1 == "vaultwarden" && row.2 == "missing_password")
    );
    assert!(
        audit
            .iter()
            .any(|row| row.1 == "vaultwarden" && row.2 == "verification_failed")
    );
    assert!(
        audit
            .iter()
            .any(|row| row.1 == "vaultwarden" && row.2 == "released")
    );
    assert!(!format!("{audit:?}").contains(fixture_password));
    assert_eq!(
        unlock(&app, cookie, ORIGIN, true, redemption).await.0,
        StatusCode::CONFLICT
    );
    // A logged-in GetRich session alone must never create a PIN for an
    // unknown stored credential. Recovery proves the exact saved vault password.
    use getrich_db::integration_settings::VaultPinResult;
    async fn recover(
        app: &Router,
        cookie: Option<&str>,
        origin: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method("POST")
            .uri("/api/account/integrations/vaultwarden/pin")
            .header(header::HOST, HOST)
            .header(header::ORIGIN, origin)
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-getrich-vault-unlock", "1");
        if let Some(cookie) = cookie {
            request = request.header(header::COOKIE, cookie);
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let body =
            serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        (status, body)
    }
    let other_cookie = Some(other_session_cookie.as_str());
    let pin = "804291";
    let make_recovery = |challenge: &Value, email: &str, secret: &str, code: &str| {
        json!({
            "origin":fixture_url,"revision":rev.to_string(),"challenge":challenge["challenge"],
            "vaultEmail":email,"masterPassword":secret,"pin":code
        })
    };
    let (_, _, pending) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    let payload = make_recovery(&pending, fixture_email, fixture_password, pin);
    assert_eq!(
        recover(&app, None, ORIGIN, payload.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        recover(&app, cookie, "https://evil.example.test", payload.clone())
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        recover(&app, other_cookie, ORIGIN, payload.clone()).await.0,
        StatusCode::CONFLICT
    );
    let wrong = make_recovery(&pending, fixture_email, "not-the-master-password", pin);
    assert_eq!(
        recover(&app, cookie, ORIGIN, wrong).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        recover(&app, cookie, ORIGIN, payload).await.0,
        StatusCode::CONFLICT
    );
    // The legacy GetRich account password does not authorize an unknown vault PIN.
    let (_, _, pending) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    assert_eq!(
        recover(
            &app,
            cookie,
            ORIGIN,
            make_recovery(&pending, fixture_email, password, pin)
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (_, _, pending) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    assert_eq!(
        recover(
            &app,
            cookie,
            ORIGIN,
            make_recovery(&pending, "wrong@example.test", fixture_password, pin)
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (_, _, pending) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    let setup = make_recovery(&pending, fixture_email, fixture_password, pin);
    let (status, configured) = recover(&app, cookie, ORIGIN, setup.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(configured["hasPin"], true);
    assert!(!configured.to_string().contains(pin));
    assert!(!configured.to_string().contains(fixture_password));
    assert_eq!(
        recover(&app, cookie, ORIGIN, setup).await.0,
        StatusCode::CONFLICT
    );
    let verifier: String = sqlx::query_scalar("SELECT verifier FROM facai.vaultwarden_unlock_pin")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(verifier.len(), 64);
    assert_ne!(verifier, pin);
    // Independent device nonces; no replay.
    let (_, _, first) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    let (_, _, second) = unlock(
        &app,
        other_cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    let redeem = json!({"origin":fixture_url,"challenge":first["challenge"],"pin":pin});
    assert_eq!(
        unlock(&app, other_cookie, ORIGIN, true, redeem.clone())
            .await
            .0,
        StatusCode::CONFLICT
    );
    let (status, headers, secret) = unlock(&app, cookie, ORIGIN, true, redeem.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(secret["masterPassword"], fixture_password);
    assert_eq!(
        unlock(&app, cookie, ORIGIN, true, redeem).await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        unlock(
            &app,
            other_cookie,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":second["challenge"],"pin":pin})
        )
        .await
        .0,
        StatusCode::OK
    );
    // Five failed PIN attempts persist across sessions and state reconstruction.
    for attempt in 0..5 {
        let session = if attempt % 2 == 0 {
            cookie
        } else {
            other_cookie
        };
        let (_, _, pending) = unlock(
            &app,
            session,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":null}),
        )
        .await;
        let (status, _, result) = unlock(
            &app,
            session,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":pending["challenge"],"pin":"000000"}),
        )
        .await;
        assert_eq!(
            status,
            if attempt == 4 {
                StatusCode::TOO_MANY_REQUESTS
            } else {
                StatusCode::FORBIDDEN
            }
        );
        assert!(result.get("masterPassword").is_none());
    }
    let generation = admin
        .store
        .vault_pin_generation(rev, email)
        .await
        .unwrap()
        .unwrap();
    let restarted = IntegrationSettingsStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    assert!(matches!(
        restarted
            .verify_vault_pin(rev, email, generation, pin)
            .await
            .unwrap(),
        VaultPinResult::Locked
    ));
    // Recovery uses known saved master even while PIN locked; old challenge is invalidated.
    let (_, _, stale) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    let (_, _, pending) = unlock(
        &app,
        other_cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    let new_pin = "721459";
    assert_eq!(
        recover(
            &app,
            other_cookie,
            ORIGIN,
            make_recovery(&pending, fixture_email, fixture_password, new_pin)
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        unlock(
            &app,
            cookie,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":stale["challenge"],"pin":pin})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert!(matches!(
        restarted
            .verify_vault_pin(rev, email, generation, pin)
            .await
            .unwrap(),
        VaultPinResult::Changed
    ));
    let generation = admin
        .store
        .vault_pin_generation(rev, email)
        .await
        .unwrap()
        .unwrap();
    // Recovery-specific limit cannot lock or modify the valid regular PIN.
    for attempt in 0..5 {
        let session = if attempt % 2 == 0 {
            cookie
        } else {
            other_cookie
        };
        let (_, _, pending) = unlock(
            &app,
            session,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":null}),
        )
        .await;
        let (status, response) = recover(
            &app,
            session,
            ORIGIN,
            make_recovery(&pending, fixture_email, "wrong-password", pin),
        )
        .await;
        assert_eq!(
            status,
            if attempt == 4 {
                StatusCode::TOO_MANY_REQUESTS
            } else {
                StatusCode::FORBIDDEN
            }
        );
        assert!(response.get("masterPassword").is_none());
    }
    assert!(matches!(
        restarted
            .recover_vault_pin(
                rev,
                email,
                fixture_url,
                fixture_email,
                fixture_password,
                pin
            )
            .await
            .unwrap(),
        VaultPinResult::Locked
    ));
    assert!(matches!(
        restarted
            .verify_vault_pin(rev, email, generation, new_pin)
            .await
            .unwrap(),
        VaultPinResult::Verified
    ));
    // Simulate expiry of the recovery-only cooldown without sleeping.
    sqlx::query("UPDATE facai.vaultwarden_connection SET pin_recovery_until=now()-interval '1 second' WHERE singleton").execute(&pool).await.unwrap();
    let (_, _, pending) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    assert_eq!(
        recover(
            &app,
            cookie,
            ORIGIN,
            make_recovery(&pending, fixture_email, fixture_password, pin)
        )
        .await
        .0,
        StatusCode::OK
    );
    let old_generation = admin
        .store
        .vault_pin_generation(rev, email)
        .await
        .unwrap()
        .unwrap();
    // Concurrency across independent DB clients does not pass the five-guess bound.
    let mut guesses = Vec::new();
    for _ in 0..6 {
        let clone = IntegrationSettingsStore::new(
            pool.clone(),
            CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
        );
        guesses.push(tokio::spawn(async move {
            clone
                .verify_vault_pin(rev, email, old_generation, "000000")
                .await
                .unwrap()
        }));
    }
    let (mut invalid, mut locked) = (0, 0);
    for guess in guesses {
        match guess.await.unwrap() {
            VaultPinResult::Invalid => invalid += 1,
            VaultPinResult::Locked => locked += 1,
            _ => panic!("unexpected PIN result"),
        }
    }
    assert_eq!((invalid, locked), (4, 2));
    let (_, _, stale_pin) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    let newrev = admin
        .store
        .write_vaultwarden(VaultwardenWrite {
            expected: Some(rev),
            origin: fixture_url,
            enabled: true,
            verified_version: Some("1.38.0"),
            owner: email,
            vault_email: Some(fixture_email),
            master_password: None,
            pin: None,
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        unlock(
            &app,
            cookie,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":stale_pin["challenge"],"pin":pin})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert!(matches!(
        admin
            .store
            .verify_vault_pin(rev, email, old_generation, pin)
            .await
            .unwrap(),
        VaultPinResult::Changed
    ));
    let (_, _, public) = req_json(&app, "GET", vault_path, cookie, None).await;
    assert_eq!(public["hasPin"], false);
    assert!(
        admin
            .store
            .read_vaultwarden_password(rev, email, fixture_url)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        admin
            .store
            .read_vaultwarden_password(newrev, email, fixture_url)
            .await
            .unwrap()
            .unwrap()
            .1,
        fixture_password
    );
    let (status,_,_)=req_json(&app,"PUT",vault_path,cookie,Some(json!({"origin":"https://other.example.invalid","revision":newrev.to_string(),"enabled":true,"vaultEmail":fixture_email}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let path = "/api/account/integrations/vaultwarden/enabled";
    let (_, _, pending_challenge) = unlock(
        &app,
        cookie,
        ORIGIN,
        true,
        json!({"origin":fixture_url,"challenge":null}),
    )
    .await;
    let (status, _, toggled) = req_json(
        &app,
        "PATCH",
        path,
        cookie,
        Some(json!({"enabled":false,"revision":newrev.to_string()})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(toggled["integration"]["providerId"], "vaultwarden");
    assert_eq!(toggled["integration"]["enabled"], false);
    assert_eq!(toggled["integration"]["health"], "disabled");
    assert!(!toggled.to_string().contains(fixture_password));
    let (_, _, disabled) = req_json(&app, "GET", vault_path, cookie, None).await;
    assert_eq!(disabled["hasPassword"], true);
    assert_eq!(disabled["vaultEmail"], fixture_email);
    assert_eq!(disabled["origin"], fixture_url);
    assert_ne!(disabled["revision"], newrev.to_string());
    assert!(vault.borrow().is_none());
    assert_eq!(
        req_json(
            &app,
            "PATCH",
            path,
            cookie,
            Some(json!({"enabled":true,"revision":newrev.to_string()}))
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        unlock(
            &app,
            cookie,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":pending_challenge["challenge"],"accountPassword":password})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        unlock(
            &app,
            cookie,
            ORIGIN,
            true,
            json!({"origin":fixture_url,"challenge":null})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let disabled_rev = uuid::Uuid::parse_str(disabled["revision"].as_str().unwrap()).unwrap();
    assert!(
        admin
            .store
            .read_vaultwarden_password(disabled_rev, email, fixture_url)
            .await
            .unwrap()
            .is_none()
    );
    // A mock already-verified version exercises re-enable without real upstream traffic.
    let restored = admin
        .store
        .set_vaultwarden_enabled(disabled_rev, true, Some("1.38.0"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        admin
            .store
            .read_vaultwarden_password(restored, email, fixture_url)
            .await
            .unwrap()
            .unwrap()
            .1,
        fixture_password
    );
    // Initial code setup must accompany an explicitly supplied master password,
    // not reuse the old encrypted secret merely because a session is logged in.
    assert!(
        admin
            .store
            .write_vaultwarden(VaultwardenWrite {
                expected: Some(restored),
                origin: fixture_url,
                enabled: true,
                verified_version: Some("1.38.0"),
                owner: email,
                vault_email: Some(fixture_email),
                master_password: None,
                pin: Some(pin),
            })
            .await
            .is_err()
    );
    let enrolled = admin
        .store
        .write_vaultwarden(VaultwardenWrite {
            expected: Some(restored),
            origin: fixture_url,
            enabled: true,
            verified_version: Some("1.38.0"),
            owner: email,
            vault_email: Some(fixture_email),
            master_password: Some(fixture_password),
            pin: Some(pin),
        })
        .await
        .unwrap()
        .unwrap();
    let initial = admin
        .store
        .read_vaultwarden_for_owner(Some(email))
        .await
        .unwrap();
    assert!(initial.has_pin && initial.has_password);
    let generation = admin
        .store
        .vault_pin_generation(enrolled, email)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        admin
            .store
            .verify_vault_pin(enrolled, email, generation, pin)
            .await
            .unwrap(),
        VaultPinResult::Verified
    ));
    admin
        .store
        .set_vaultwarden_enabled(enrolled, false, Some("1.38.0"))
        .await
        .unwrap()
        .unwrap();
    println!(
        "Vaultwarden encrypted credentials owner, CSRF, single-use nonce, CAS, disabled release PASS"
    );

    // 1. Google Translate E2E
    let (st, _, gt_saved) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/google-translate",
        cookie,
        Some(json!({"apiKey": "valid-gt-key-1234", "defaultTargetLanguage": "zh-CN"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(gt_saved["health"], "healthy");
    assert!(!gt_saved.to_string().contains("valid-gt-key-1234"));

    let (st, _, gt_res) = req_json(
        &app,
        "POST",
        "/api/account/integrations/google-translate/translate",
        cookie,
        Some(json!({"texts": ["Hello world"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        gt_res["translations"][0]["translatedText"],
        "译文:Hello world"
    );

    // Rate limit feedback
    counters.gt_rate_limit.store(true, Ordering::SeqCst);
    let (st, _, gt_err) = req_json(
        &app,
        "POST",
        "/api/account/integrations/google-translate/translate",
        cookie,
        Some(json!({"texts": ["Hello"]})),
    )
    .await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(gt_err["error"], "rate_limited");
    counters.gt_rate_limit.store(false, Ordering::SeqCst);

    // Disable keeps credentials and blocks translate calls, including ordinary paused edits.
    let before_disable = counters.gt_calls.load(Ordering::SeqCst);
    let (st, _, disabled_gt) = req_json(
        &app,
        "PATCH",
        "/api/account/integrations/google-translate/enabled",
        cookie,
        Some(json!({"enabled": false, "revision": gt_saved["revision"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, dis_err) = req_json(
        &app,
        "POST",
        "/api/account/integrations/google-translate/translate",
        cookie,
        Some(json!({"texts": ["Hello"]})),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(dis_err["error"], "integration_disabled");
    let (st, _, paused_edit) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/google-translate",
        cookie,
        Some(
            json!({"revision":disabled_gt["integration"]["revision"],"defaultTargetLanguage":"en"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(paused_edit["enabled"], false);
    assert_eq!(paused_edit["defaultTargetLanguage"], "en");
    assert_eq!(before_disable, counters.gt_calls.load(Ordering::SeqCst));

    // 2. Amazon SP-API & Ads
    let (st, _, sp_res) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/amazon-sp-api",
        cookie,
        Some(json!({
            "region": "na",
            "clientId": "amzn1.sp.client",
            "clientSecret": "sp-secret-ok",
            "refreshToken": "sp-refresh-ok"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sp_res["selectedMarketplaceId"], "ATVPDKIKX0DER");
    let initial_authorization = sp_res["defaultAuthorizationId"].as_str().unwrap();
    assert_eq!(sp_res["authorizations"].as_array().unwrap().len(), 1);
    let (st, _, second_sp) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/amazon-sp-api",
        cookie,
        Some(json!({
            "region": "fe", "clientId": "amzn1.sp.client",
            "newAuthorization": true, "preset": "jp", "name": "JP", "refreshToken": "sp-refresh-jp",
            "sellerId": "SELLER-JP", "revision": sp_res["revision"],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let grants = second_sp["authorizations"].as_array().unwrap();
    assert_eq!(grants.len(), 2);
    assert_eq!(second_sp["defaultAuthorizationId"], initial_authorization);
    let second_id = grants[1]["id"].as_str().unwrap();
    assert_ne!(second_id, initial_authorization);
    assert_eq!(grants[1]["name"], "JP");
    assert_eq!(grants[1]["region"], "fe");
    assert_eq!(grants[1]["sellerId"], "SELLER-JP");
    assert_eq!(grants[1]["selectedMarketplaceId"], "A1VC38T7YXB528");
    assert_eq!(grants[0]["selectedMarketplaceId"], "ATVPDKIKX0DER");
    assert!(!second_sp.to_string().contains("sp-refresh-jp"));
    assert!(!second_sp.to_string().contains("sp-refresh-ok"));
    assert!(!second_sp.to_string().contains("sp-secret-ok"));
    let (st, _, edited_sp) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/amazon-sp-api",
        cookie,
        Some(json!({
            "region": "fe", "clientId": "amzn1.sp.client", "authorizationId": second_id,
            "name": "Japan", "makeDefault": true, "revision": second_sp["revision"],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(edited_sp["defaultAuthorizationId"], second_id);
    assert_eq!(edited_sp["selectedMarketplaceId"], "A1VC38T7YXB528");
    assert_eq!(edited_sp["authorizations"].as_array().unwrap().len(), 2);
    assert_eq!(edited_sp["authorizations"][1]["preset"], "jp");
    assert!(edited_sp["authorizations"][0].get("preset").is_none());
    let (st, _, tested_sp) = req_json(
        &app,
        "POST",
        "/api/account/integrations/amazon-sp-api/test",
        cookie,
        Some(json!({"region":"na", "authorizationId":initial_authorization})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        tested_sp["marketplaces"][0]["marketplaceId"],
        "ATVPDKIKX0DER"
    );
    let (st, _, wrong_region) = req_json(
        &app,
        "POST",
        "/api/account/integrations/amazon-sp-api/test",
        cookie,
        Some(json!({"region":"eu", "authorizationId":initial_authorization})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(wrong_region["state"], "not_configured");
    let (st, _, _) = req_json(
        &app, "PUT", "/api/account/integrations/amazon-sp-api", cookie,
        Some(json!({"region":"fe", "clientId":"amzn1.sp.client", "authorizationId":second_id, "revision":second_sp["revision"]})),
    ).await;
    assert_eq!(st, StatusCode::CONFLICT);
    let (st, _, _) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/amazon-sp-api",
        cookie,
        Some(json!({
            "region": "fe", "clientId": "amzn1.sp.client", "newAuthorization": true,
            "name": "AU", "revision": edited_sp["revision"],
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let path = "/api/account/integrations/amazon-sp-api";
    for (preset, region) in [("jp", "fe"), ("au", "eu")] {
        let (status, _, _) = req_json(
            &app,
            "PUT",
            path,
            cookie,
            Some(json!({
                "newAuthorization": true, "region":region, "clientId":"amzn1.sp.client",
                "preset":preset, "refreshToken":"sp-refresh-au", "revision":edited_sp["revision"]
            })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let (status, _, third) = req_json(&app, "PUT", path, cookie, Some(json!({
        "newAuthorization":true, "region":"fe", "clientId":"amzn1.sp.client",
        "name":"Japan", "preset":"au", "refreshToken":"sp-refresh-au", "revision":edited_sp["revision"]
    }))).await;
    assert_eq!(status, StatusCode::OK);
    let au_id = &third["authorizations"][2]["id"];
    assert_ne!(au_id, second_id);
    assert_eq!(
        third["authorizations"][2]["selectedMarketplaceId"],
        "A39IBJ37TRP1C6"
    );
    assert_eq!(third["authorizations"][1], edited_sp["authorizations"][1]);
    assert_eq!(third["defaultAuthorizationId"], second_id);
    let rotate = |secret: &str| {
        Some(json!({
            "authorizationId":au_id, "region":"fe", "clientId":"amzn1.sp.client",
            "clientSecret":secret, "revision":third["revision"]
        }))
    };
    let (status, _, _) = req_json(&app, "PUT", path, cookie, rotate("sp-secret-rejected")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, _, unchanged) = req_json(&app, "GET", path, cookie, None).await;
    assert_eq!(unchanged, third);
    let before_rotation = counters.lwa_calls.load(Ordering::SeqCst);
    let (status, _, rotated) = req_json(&app, "PUT", path, cookie, rotate("sp-secret-new")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        counters.lwa_calls.load(Ordering::SeqCst),
        before_rotation + 3
    );
    assert_eq!(rotated["defaultAuthorizationId"], second_id);
    assert_eq!(rotated["authorizations"][2]["id"], *au_id);
    assert_eq!(rotated["authorizations"][2]["preset"], "au");
    assert!(!rotated.to_string().contains("sp-refresh"));
    assert!(!rotated.to_string().contains("sp-secret"));

    let (st, _, _) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/amazon-ads",
        cookie,
        Some(json!({
            "region": "na",
            "clientId": "amzn1.ads.client",
            "clientSecret": "ads-secret-ok"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, ads_headers, ads_start) = req_json(
        &app,
        "POST",
        "/api/account/integrations/amazon-ads/oauth/start",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ads_auth_url = Url::parse(ads_start["authorizationUrl"].as_str().unwrap()).unwrap();
    let ads_state = ads_auth_url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .unwrap()
        .1
        .into_owned();
    let ads_oauth_cookie = ads_headers
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let combined_cookie = format!("{session_cookie}; {ads_oauth_cookie}");
    let (st, tab_headers, tab_start) = req_json(
        &app,
        "POST",
        "/api/account/integrations/amazon-ads/oauth/start",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let tab_url = Url::parse(tab_start["authorizationUrl"].as_str().unwrap()).unwrap();
    let tab_state = tab_url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .unwrap()
        .1
        .into_owned();
    let tab_cookie = tab_headers[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    assert_ne!(
        tab_cookie.split('=').next(),
        ads_oauth_cookie.split('=').next()
    );

    // Cross-origin GET carries the Lax intent cookie, not the Strict admin
    // session. The HTML response performs only a same-origin continuation.
    let ads_path =
        format!("/api/integrations/amazon-ads/callback?code=ads-code-1&state={ads_state}");
    let (st, headers) = req_get_raw(&app, &ads_path, Some(&ads_oauth_cookie)).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        headers[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/html")
    );
    assert!(headers.contains_key(header::CONTENT_SECURITY_POLICY));
    assert!(!headers.contains_key(header::LOCATION));

    let finish_path = format!("{ads_path}&finish=1");
    let wrong_session_cookie = format!("{other_session_cookie}; {ads_oauth_cookie}");
    let (st, headers) = req_get_raw(&app, &finish_path, Some(&wrong_session_cookie)).await;
    assert_eq!(st, StatusCode::FOUND);
    assert!(
        headers[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=state_expired")
    );
    // Mixing a sibling tab's cookie into this callback is also rejected, without
    // consuming either intent.
    let wrong_tab_cookie = format!("{session_cookie}; {tab_cookie}");
    let (st, headers) = req_get_raw(&app, &finish_path, Some(&wrong_tab_cookie)).await;
    assert_eq!(st, StatusCode::FOUND);
    assert!(
        headers[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=state_mismatch")
    );

    let (cb_st, cb_hdrs) = req_get_raw(&app, &finish_path, Some(&combined_cookie)).await;
    assert_eq!(cb_st, StatusCode::FOUND);
    assert!(
        cb_hdrs[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=connected")
    );

    let (st, headers) = req_get_raw(&app, &finish_path, Some(&combined_cookie)).await;
    assert_eq!(st, StatusCode::FOUND);
    assert!(
        headers[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=state_expired")
    );

    // Tab B is independent of consumed tab A, even though A updated config.
    let (st, headers) = req_get_raw(
        &app,
        &format!(
            "/api/integrations/amazon-ads/callback?error=access_denied&state={tab_state}&finish=1"
        ),
        Some(&wrong_tab_cookie),
    )
    .await;
    assert_eq!(st, StatusCode::FOUND);
    assert!(
        headers[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=denied")
    );

    let (st, _, ads_cfg) = req_json(
        &app,
        "GET",
        "/api/account/integrations/amazon-ads",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ads_cfg["authorized"], true);
    assert_eq!(ads_cfg["selectedProfileId"], "99887766");

    // All Meta callback paths use the same durable, one-time browser intent.
    // Use provider denial (no authorization code) so this never contacts Meta.
    for service in ["facebook", "instagram", "threads"] {
        let prefix = format!("/api/account/integrations/meta/{service}");
        let mut body = json!({
            "enabled": true, "appId": "1234567890", "appSecret": "synthetic-fixture-secret"
        });
        if service != "threads" {
            body["verifyToken"] = json!("synthetic-fixture-token");
            body["configId"] = json!(if service == "instagram" { "555" } else { "666" });
        }
        if service == "instagram" {
            body["appSecret"] = Value::Null;
            body["reuseFacebookSecret"] = json!(true);
            body["confirmNonExpiring"] = json!(true);
            body["appId"] = json!("999");
            let (status, _, _) = req_json(
                &app,
                "PUT",
                &format!("{prefix}/configuration"),
                cookie,
                Some(body.clone()),
            )
            .await;
            assert_eq!(status, StatusCode::CONFLICT);
            body["appId"] = json!("1234567890");
        }
        let (st, _, configured) = req_json(
            &app,
            "PUT",
            &format!("{prefix}/configuration"),
            cookie,
            Some(body),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{service} config");
        let (st, _, summary) = req_json(
            &app,
            "GET",
            &format!("{prefix}/configuration"),
            cookie,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        for data in [&summary, &configured] {
            assert!(!data.to_string().contains("synthetic-fixture"));
            assert_eq!(data["hasAppSecret"], true);
            if service != "threads" {
                assert_eq!(data["hasVerifyToken"], true);
                assert_eq!(data["configured"], true);
                assert_eq!(data["hasAccessToken"], false);
                assert_eq!(data["connectedAccounts"], 0);
            }
        }
        let (st, headers, started) =
            req_json(&app, "GET", &format!("{prefix}/oauth/start"), cookie, None).await;
        assert_eq!(st, StatusCode::OK, "{service} oauth start");
        let url = Url::parse(started["authorizeUrl"].as_str().unwrap()).unwrap();
        let params = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(params["client_id"], "1234567890");
        assert!(params["redirect_uri"].ends_with(&format!("{prefix}/oauth/callback")));
        if service == "threads" {
            assert_eq!(url.host_str(), Some("threads.com"));
            assert_eq!(params["scope"], "threads_basic");
        } else {
            assert_eq!(url.host_str(), Some("www.facebook.com"));
            assert_eq!(
                params["config_id"],
                if service == "instagram" { "555" } else { "666" }
            );
            assert!(!params.contains_key("scope"));
        }
        let state = url
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .into_owned();
        let intent_cookie = headers[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        let path = format!("{prefix}/oauth/callback?state={state}&error=access_denied");
        let (st, _) = req_get_raw(&app, &path, Some(intent_cookie)).await;
        assert_eq!(st, StatusCode::OK, "{service} lax first hop");
        let path = format!("{path}&finish=1");
        let wrong = format!("{other_session_cookie}; {intent_cookie}");
        let (st, headers) = req_get_raw(&app, &path, Some(&wrong)).await;
        assert_eq!(st, StatusCode::SEE_OTHER);
        assert!(
            headers[header::LOCATION]
                .to_str()
                .unwrap()
                .contains("meta=state_expired")
        );
        let right = format!("{session_cookie}; {intent_cookie}");
        let (st, headers) = req_get_raw(&app, &path, Some(&right)).await;
        assert_eq!(st, StatusCode::SEE_OTHER);
        assert!(
            headers[header::LOCATION]
                .to_str()
                .unwrap()
                .contains("meta=denied")
        );
        let (st, headers) = req_get_raw(&app, &path, Some(&right)).await;
        assert_eq!(st, StatusCode::SEE_OTHER);
        assert!(
            headers[header::LOCATION]
                .to_str()
                .unwrap()
                .contains("meta=state_expired")
        );
    }

    // Profiles can temporarily fail after authorization succeeds. Persist the
    // credential, but do not present this as a verified connection.
    counters
        .ads_profiles_unavailable
        .store(true, Ordering::SeqCst);
    let (st, headers, started) = req_json(
        &app,
        "POST",
        "/api/account/integrations/amazon-ads/oauth/start",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let auth_url = Url::parse(started["authorizationUrl"].as_str().unwrap()).unwrap();
    let state = auth_url
        .query_pairs()
        .find(|(key, _)| key == "state")
        .unwrap()
        .1
        .into_owned();
    let oauth = headers[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let combined = format!("{session_cookie}; {oauth}");
    let (st, headers) = req_get_raw(
        &app,
        &format!("/api/integrations/amazon-ads/callback?code=ads-code-2&state={state}"),
        Some(&combined),
    )
    .await;
    assert_eq!(st, StatusCode::FOUND);
    assert!(
        headers[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=unavailable")
    );
    let (st, _, ads_cfg) = req_json(
        &app,
        "GET",
        "/api/account/integrations/amazon-ads",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ads_cfg["authorized"], true);
    assert_eq!(ads_cfg["health"], "error");
    counters
        .ads_profiles_unavailable
        .store(false, Ordering::SeqCst);

    // An earlier pending authorization cannot reconnect after disconnect.
    let (st, headers, started) = req_json(
        &app,
        "POST",
        "/api/account/integrations/amazon-ads/oauth/start",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let auth_url = Url::parse(started["authorizationUrl"].as_str().unwrap()).unwrap();
    let state = auth_url
        .query_pairs()
        .find(|(key, _)| key == "state")
        .unwrap()
        .1
        .into_owned();
    let oauth = headers[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let combined = format!("{session_cookie}; {oauth}");
    let (st, _, _) = req_json(
        &app,
        "POST",
        "/api/account/integrations/amazon-ads/disconnect",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, headers) = req_get_raw(
        &app,
        &format!("/api/integrations/amazon-ads/callback?code=ads-code-3&state={state}"),
        Some(&combined),
    )
    .await;
    assert_eq!(st, StatusCode::FOUND);
    assert!(
        headers[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=save_conflict")
    );
    let (st, _, ads_cfg) = req_json(
        &app,
        "GET",
        "/api/account/integrations/amazon-ads",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ads_cfg["authorized"], false);

    // 3. Etsy PKCE + State Replay Guard + Disconnect
    let (st, _, _) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/etsy",
        cookie,
        Some(json!({"keystring":"etsy-key-001","scopes":["shops_r"]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _, _) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/etsy",
        cookie,
        Some(json!({"keystring": "etsy-key-001", "sharedSecret": "etsy-shared-fixture", "scopes": ["shops_r"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, etsy_headers, etsy_start) = req_json(
        &app,
        "POST",
        "/api/account/integrations/etsy/oauth/start",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let etsy_url = Url::parse(etsy_start["authorizationUrl"].as_str().unwrap()).unwrap();
    assert_eq!(
        etsy_url
            .query_pairs()
            .find(|(k, _)| k == "code_challenge_method")
            .unwrap()
            .1,
        "S256"
    );
    let expected_scopes = [
        "address_r",
        "address_w",
        "email_r",
        "listings_d",
        "listings_r",
        "listings_w",
        "profile_r",
        "profile_w",
        "shops_r",
        "shops_w",
        "transactions_r",
        "transactions_w",
    ];
    assert_eq!(
        etsy_url
            .query_pairs()
            .find(|(k, _)| k == "scope")
            .unwrap()
            .1,
        expected_scopes.join(" ")
    );
    assert_eq!(etsy_start["scopes"], json!(expected_scopes));
    assert!(
        etsy_start["callbackUrl"]
            .as_str()
            .unwrap()
            .ends_with("/api/integrations/etsy/callback")
    );
    let etsy_state = etsy_url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .unwrap()
        .1
        .into_owned();
    let etsy_oauth_cookie = etsy_headers
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let etsy_combined = format!("{session_cookie}; {etsy_oauth_cookie}");
    let (cb_st, cb_hdrs) = req_get_raw(
        &app,
        &format!("/api/integrations/etsy/callback?code=etsy-code-1&state={etsy_state}"),
        Some(&etsy_combined),
    )
    .await;
    assert_eq!(cb_st, StatusCode::FOUND);
    assert!(
        cb_hdrs[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=connected")
    );

    let (st, _, cfg) = req_json(&app, "GET", "/api/account/integrations/etsy", cookie, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg["authorized"], true);
    assert_eq!(cfg["scopes"], json!(expected_scopes));
    assert_eq!(cfg["grantedScopes"], json!(["listings_w", "shops_r"]));
    assert_eq!(cfg["callbackUrl"], etsy_start["callbackUrl"]);
    // Saving existing configuration preserves actual grant rather than fabricating or discarding it.
    let (st, _, saved_cfg) = req_json(
        &app, "PUT", "/api/account/integrations/etsy", cookie,
        Some(json!({"keystring": "etsy-key-001", "revision": cfg["revision"], "scopes": expected_scopes})),
    ).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(saved_cfg["authorized"], true);
    assert_eq!(saved_cfg["grantedScopes"], cfg["grantedScopes"]);

    // Replay same state must fail
    let (replay_st, replay_hdrs) = req_get_raw(
        &app,
        &format!("/api/integrations/etsy/callback?code=etsy-code-1&state={etsy_state}"),
        Some(&etsy_combined),
    )
    .await;
    assert_eq!(replay_st, StatusCode::FOUND);
    assert!(
        !replay_hdrs[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=connected")
    );

    counters
        .etsy_refresh_rate_limited
        .store(true, Ordering::SeqCst);
    let (st, _, throttled) = req_json(
        &app,
        "POST",
        "/api/account/integrations/etsy/verify",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(throttled["state"], "rate_limited");
    let (st, _, cfg) = req_json(&app, "GET", "/api/account/integrations/etsy", cookie, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(cfg["health"], "error");
    assert_eq!(cfg["authorized"], true);

    counters
        .etsy_refresh_rate_limited
        .store(false, Ordering::SeqCst);
    let (st, _, refreshed) = req_json(
        &app,
        "POST",
        "/api/account/integrations/etsy/verify",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(refreshed["state"], "verified");
    assert_eq!(refreshed["refreshed"], true);
    let (st, _, cfg) = req_json(&app, "GET", "/api/account/integrations/etsy", cookie, None).await;
    assert_eq!(st, StatusCode::OK);
    // Refresh fixture omits scope. It must not be mistaken for wider consent.
    assert_eq!(cfg["grantedScopes"], json!(["listings_w", "shops_r"]));

    let (st, _, reused) = req_json(
        &app,
        "POST",
        "/api/account/integrations/etsy/verify",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reused["state"], "verified");
    assert_eq!(reused["refreshed"], false);
    assert_eq!(counters.etsy_refresh_calls.load(Ordering::SeqCst), 2);

    // Disabled providers refuse both new and previously started consent, while
    // retaining previously saved grants. Re-enabling is explicit.
    for service in ["amazon-ads", "etsy"] {
        let path = format!("/api/account/integrations/{service}");
        let (st, _, before) = req_json(&app, "GET", &path, cookie, None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(before["enabled"], true);
        let (st, headers, started) =
            req_json(&app, "POST", &format!("{path}/oauth/start"), cookie, None).await;
        assert_eq!(st, StatusCode::OK);
        let url = Url::parse(started["authorizationUrl"].as_str().unwrap()).unwrap();
        let state = url
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .into_owned();
        let intent_cookie = headers[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        let callback_cookie = format!("{session_cookie}; {intent_cookie}");
        let (st, _, _) = req_json(
            &app,
            "PATCH",
            &format!("{path}/enabled"),
            cookie,
            Some(json!({"enabled":false,"revision":before["revision"]})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let (st, _, blocked) =
            req_json(&app, "POST", &format!("{path}/oauth/start"), cookie, None).await;
        assert_eq!(st, StatusCode::CONFLICT);
        assert_eq!(blocked["error"], "integration_disabled");
        let (st, headers) = req_get_raw(
            &app,
            &format!(
                "/api/integrations/{service}/callback?code=must-not-exchange&state={state}&finish=1"
            ),
            Some(&callback_cookie),
        )
        .await;
        assert_eq!(st, StatusCode::FOUND);
        assert!(
            headers[header::LOCATION]
                .to_str()
                .unwrap()
                .contains("oauth=disabled")
        );
        let (st, _, disabled) = req_json(&app, "GET", &path, cookie, None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(disabled["enabled"], false);
        assert_eq!(disabled["authorized"], before["authorized"]);
        let (st, _, _) = req_json(
            &app,
            "PATCH",
            &format!("{path}/enabled"),
            cookie,
            Some(json!({"enabled":true,"revision":disabled["revision"]})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    let (st, _, etsy_disc) = req_json(
        &app,
        "POST",
        "/api/account/integrations/etsy/disconnect",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(etsy_disc["disconnected"], true);
    assert!(etsy_disc["message"].as_str().unwrap().contains("未撤销"));

    // 4. Medusa (pk_ rejected, SSRF checked in unit tests, sk_ verified)
    let (st, _, med_pk) = req_json(
        &app,
        "POST",
        "/api/account/integrations/medusa/test",
        cookie,
        Some(
            json!({"baseUrl": "https://shop.example.com", "secretApiKey": "pk_publishable_wrong"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(med_pk["state"], "invalid_key");

    let (st, _, med_ok) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/medusa",
        cookie,
        Some(json!({"baseUrl": "https://shop.example.com", "secretApiKey": "sk_medusa_valid"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(med_ok["selectedStoreId"], "store_01");
    assert_eq!(med_ok["baseUrl"], "https://shop.example.com");
    let medusa_calls = counters.medusa_store_calls.load(Ordering::SeqCst);
    let (st, _, no_key) = req_json(
        &app,
        "POST",
        "/api/account/integrations/medusa/test",
        cookie,
        Some(json!({"baseUrl":"https://new-shop.example.com"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(no_key["state"], "not_configured");
    let (st, _, _) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/medusa",
        cookie,
        Some(json!({"baseUrl":"https://new-shop.example.com", "revision":med_ok["revision"]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(
        counters.medusa_store_calls.load(Ordering::SeqCst),
        medusa_calls
    );
    let (st, _, same_origin) = req_json(
        &app,
        "POST",
        "/api/account/integrations/medusa/test",
        cookie,
        Some(json!({"baseUrl":"https://SHOP.example.com/"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(same_origin["state"], "verified");
    assert_eq!(
        counters.medusa_store_calls.load(Ordering::SeqCst),
        medusa_calls + 1
    );

    // Workspace tool stays disabled until both explicit origin and integration exist.
    let settings_path = "/api/account/tools/settings";
    let quote_path = "/api/account/tools/shipping-rates";
    // Explicit test declaration (hypothetical printed cards), not a production preset.
    let declaration = json!({
        "description":"Printed paper cards","countryOfManufacture":"CN","quantity":2,
        "netWeightKg":1.0,"declaredValue":20.0,"declaredCurrency":"USD","dutiesPayer":"sender"
    });
    let quote_body = json!({"destinationCountry":"US","destinationPostalCode":"90001","destinationCity":"Los Angeles","destinationStateProvince":"CA","weight":1.2,"customsDeclaration":declaration});

    let (st, _, default_tools) = req_json(&app, "GET", settings_path, cookie, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(default_tools["available"], false);
    assert_eq!(default_tools["enabled"], false);
    assert!(default_tools["originCountry"].is_null());
    assert_eq!(
        req_json(&app, "GET", settings_path, None, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        req_json(
            &app,
            "PATCH",
            settings_path,
            None,
            Some(json!({"enabled":false}))
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        req_json(&app, "POST", quote_path, None, Some(quote_body.clone()))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        req_json(&app, "POST", quote_path, cookie, Some(quote_body.clone()))
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        req_json(
            &app,
            "PATCH",
            settings_path,
            cookie,
            Some(json!({"enabled":true,"originCountry":"CN"}))
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let (st, _, origin_saved) = req_json(&app, "PATCH", settings_path, cookie, Some(json!({"enabled":false,"originCountry":"cn","originPostalCode":"518000","originCity":"Shenzhen","originStateProvince":"GD"}))).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(origin_saved["originCountry"], "CN");
    assert_eq!(origin_saved["originPostalCode"], "518000");
    assert_eq!(origin_saved["originStateProvince"], "GD");

    // 5. Shipping (FedEx, UPS, YunTu)
    for provider in ["fedex", "ups", "yuntu"] {
        let path = format!("/api/account/integrations/{provider}");
        let (status, _, config) = req_json(&app, "GET", &path, cookie, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(config["configured"], false);
        assert_eq!(config["environment"], "production");
    }
    let (st, _, _) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/fedex",
        cookie,
        Some(json!({"environment": "sandbox", "accountNumber": "123456789", "apiKey": "fx-key", "secretKey": "fx-sec"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, ups_saved) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/ups",
        cookie,
        Some(json!({"environment": "sandbox", "accountNumber": "987654", "clientId": "ups-cid", "clientSecret": "ups-sec"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = req_json(
        &app,
        "PUT",
        "/api/account/integrations/yuntu",
        cookie,
        Some(json!({
            "environment": "sandbox", "appId": "yt-app", "appSecret": "yt-sec",
            "sourceKey": "fixture-source", "originCode": "SZX"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let yuntu_path = "/api/account/integrations/yuntu";
    let (_, _, saved) = req_json(&app, "GET", yuntu_path, cookie, None).await;
    let (st, _, retained) = req_json(
        &app,
        "PUT",
        yuntu_path,
        cookie,
        Some(json!({
            "environment":"sandbox", "appId":"yt-app", "revision":saved["revision"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(retained["sourceKey"], "fixture-source");
    assert_eq!(retained["originCode"], "SZX");
    let (st, _, cleared) = req_json(
        &app,
        "PUT",
        yuntu_path,
        cookie,
        Some(json!({
            "environment":"sandbox", "appId":"yt-app", "revision":retained["revision"],
            "sourceKey":null, "originCode":null
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(cleared["sourceKey"].is_null() && cleared["originCode"].is_null());

    // A scope change must never carry credentials into tests or saved settings.
    for (provider, edit) in [
        (
            "fedex",
            json!({"environment":"sandbox","accountNumber":"987654321"}),
        ),
        (
            "ups",
            json!({"environment":"sandbox","accountNumber":"123456","clientId":"ups-cid"}),
        ),
        (
            "ups",
            json!({"environment":"sandbox","accountNumber":"987654","clientId":"other-cid"}),
        ),
        (
            "yuntu",
            json!({"environment":"sandbox","appId":"other-app"}),
        ),
        (
            "fedex",
            json!({"environment":"production","accountNumber":"123456789"}),
        ),
        (
            "ups",
            json!({"environment":"production","accountNumber":"987654","clientId":"ups-cid"}),
        ),
        (
            "yuntu",
            json!({"environment":"production","appId":"yt-app"}),
        ),
    ] {
        let path = format!("/api/account/integrations/{provider}");
        let (status, _, test) = req_json(
            &app,
            "POST",
            &format!("{path}/test"),
            cookie,
            Some(edit.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(test["state"], "not_configured");
        let (_, _, config) = req_json(&app, "GET", &path, cookie, None).await;
        let mut update = edit;
        update["revision"] = config["revision"].clone();
        assert_eq!(
            req_json(&app, "PUT", &path, cookie, Some(update)).await.0,
            StatusCode::BAD_REQUEST
        );
        let (_, _, unchanged) = req_json(&app, "GET", &path, cookie, None).await;
        assert_eq!(unchanged["environment"], "sandbox");
        assert_eq!(unchanged["revision"], config["revision"]);
    }

    let (st, _, tools) = req_json(&app, "GET", settings_path, cookie, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tools["available"], true);
    assert_eq!(tools["effectiveEnabled"], false);
    assert_eq!(tools["availableProviders"].as_array().unwrap().len(), 3);
    let (st, _, _) = req_json(
        &app,
        "PATCH",
        settings_path,
        cookie,
        Some(json!({"enabled":true,"originCountry":"ZZ","revision":origin_saved["revision"]})),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _, enabled) = req_json(
        &app,
        "PATCH",
        settings_path,
        cookie,
        Some(json!({"enabled":true,"revision":origin_saved["revision"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(enabled["effectiveEnabled"], true);
    assert_eq!(enabled["originPostalCode"], "518000");
    assert_eq!(
        req_json(
            &app,
            "PATCH",
            settings_path,
            cookie,
            Some(json!({"enabled":false,"revision":origin_saved["revision"]}))
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let mut forged_origin = quote_body.clone();
    forged_origin["originCountry"] = json!("GB");
    assert_eq!(
        req_json(&app, "POST", quote_path, cookie, Some(forged_origin))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let mut invalid_dims = quote_body.clone();
    invalid_dims["length"] = json!(5);
    assert_eq!(
        req_json(&app, "POST", quote_path, cookie, Some(invalid_dims))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let mut invalid_dest = quote_body.clone();
    invalid_dest["destinationCountry"] = json!("ZZ");
    assert_eq!(
        req_json(&app, "POST", quote_path, cookie, Some(invalid_dest))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    // Live FedEx Rate API accepts an ordinary cross-border quote without
    // customs; only transit-time estimation needs the declaration.
    let mut no_customs = quote_body.clone();
    no_customs
        .as_object_mut()
        .unwrap()
        .remove("customsDeclaration");
    let (st, _, partial) = req_json(&app, "POST", quote_path, cookie, Some(no_customs)).await;
    assert_eq!(st, StatusCode::OK);
    let partial_carriers = partial["carriers"].as_array().unwrap();
    let ordinary_fedex = partial_carriers
        .iter()
        .find(|c| c["providerId"] == "fedex")
        .unwrap();
    assert_eq!(ordinary_fedex["success"], true);
    let basic_payload = counters.fedex_last_quote.lock().await.clone().unwrap();
    assert_eq!(
        basic_payload["rateRequestControlParameters"]["returnTransitTimes"],
        false
    );
    assert!(
        basic_payload["requestedShipment"]
            .get("customsClearanceDetail")
            .is_none()
    );
    assert!(
        partial_carriers
            .iter()
            .any(|c| c["providerId"] == "ups" && c["success"] == true)
    );
    assert!(
        partial_carriers
            .iter()
            .any(|c| c["providerId"] == "yuntu" && c["success"] == true)
    );
    let mut estimate = quote_body.clone();
    estimate
        .as_object_mut()
        .unwrap()
        .remove("customsDeclaration");
    estimate["shipDate"] = json!(
        (chrono::Utc::now() + chrono::Duration::days(1))
            .date_naive()
            .to_string()
    );
    estimate["providers"] = json!(["fedex"]);
    let (st, _, result) = req_json(&app, "POST", quote_path, cookie, Some(estimate)).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(result["carriers"][0]["success"], true);
    assert!(
        result["carriers"][0]["warning"]
            .as_str()
            .unwrap()
            .contains("10 USD")
    );
    let estimated_payload = counters.fedex_last_quote.lock().await.clone().unwrap();
    assert_eq!(
        estimated_payload["rateRequestControlParameters"]["returnTransitTimes"],
        true
    );
    assert_eq!(
        estimated_payload["requestedShipment"]["customsClearanceDetail"]["customsValue"],
        json!({"amount":10.0,"currency":"USD"})
    );
    assert_eq!(
        estimated_payload["requestedShipment"]["customsClearanceDetail"]["dutiesPayment"]["paymentType"],
        "SENDER"
    );

    // Forged or invalid declaration is rejected before providers are called.
    for (key, value) in [
        ("netWeightKg", json!(1.3)),
        ("quantity", json!(0)),
        ("declaredValue", json!(0)),
        ("declaredCurrency", json!("ZZZ")),
        ("countryOfManufacture", json!("ZZ")),
    ] {
        let mut bad = quote_body.clone();
        bad["customsDeclaration"][key] = value;
        assert_eq!(
            req_json(&app, "POST", quote_path, cookie, Some(bad))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
    }
    let (st, _, tool_rates) =
        req_json(&app, "POST", quote_path, cookie, Some(quote_body.clone())).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(tool_rates["carriers"].as_array().unwrap().len(), 3);
    let fedex_payload = counters
        .fedex_last_quote
        .lock()
        .await
        .clone()
        .expect("live FedEx mock received tool quote");
    let shipper = &fedex_payload["requestedShipment"]["shipper"]["address"];
    assert_eq!(shipper["countryCode"], "CN");
    assert_eq!(shipper["postalCode"], "518000");
    assert_eq!(shipper["city"], "Shenzhen");
    assert_eq!(shipper["stateOrProvinceCode"], "GD");
    assert_eq!(
        fedex_payload["rateRequestControlParameters"]["returnTransitTimes"],
        true
    );
    let customs = &fedex_payload["requestedShipment"]["customsClearanceDetail"];
    assert_eq!(customs["documentContent"], "NON_DOCUMENTS");
    assert_eq!(customs["dutiesPayment"]["paymentType"], "SENDER");
    assert_eq!(customs["customsValue"]["amount"], 20.0);
    assert_eq!(customs["customsValue"]["currency"], "USD");
    assert_eq!(customs["commodities"][0]["countryOfManufacture"], "CN");
    assert_eq!(
        customs["commodities"][0]["description"],
        "Printed paper cards"
    );
    assert_eq!(customs["commodities"][0]["weight"]["value"], 1.0);
    assert_eq!(customs["commodities"][0]["unitPrice"]["amount"], 10.0);

    assert!(
        tool_rates["carriers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["success"] == true)
    );

    // HK and AE live rating require an explicit blank FedEx postalCode, not a made-up code.
    let mut hk_quote = quote_body.clone();
    hk_quote["destinationCountry"] = json!("HK");
    hk_quote["destinationPostalCode"] = Value::Null;
    hk_quote["destinationCity"] = json!("Hong Kong");
    hk_quote["destinationStateProvince"] = Value::Null;
    hk_quote["providers"] = json!(["fedex"]);
    let (st, _, hk_outcome) = req_json(&app, "POST", quote_path, cookie, Some(hk_quote)).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hk_outcome["carriers"][0]["success"], true);
    let request = counters.fedex_last_quote.lock().await.clone().unwrap();
    assert_eq!(
        request["requestedShipment"]["recipient"]["address"]["postalCode"],
        ""
    );
    assert_eq!(
        request["requestedShipment"]["recipient"]["address"]["city"],
        "Hong Kong"
    );

    // Two quote slots are shared by the new tool and the old trial endpoint.
    // Hold both upstream requests at a deterministic barrier, verify a third
    // fails immediately with 429 and is never sent to the provider.
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    *counters.fedex_quote_barrier.lock().await = Some(barrier.clone());
    let a_app = app.clone();
    let a_cookie = session_cookie.clone();
    let a_req = json!({"destinationCountry":"US","destinationPostalCode":"90001","destinationStateProvince":"CA","weight":1.0,"providers":["fedex"],"customsDeclaration":declaration});
    let a = tokio::spawn(async move {
        req_json(&a_app, "POST", quote_path, Some(&a_cookie), Some(a_req))
            .await
            .0
    });
    let b_app = app.clone();
    let b_cookie = session_cookie.clone();
    let b_declaration = declaration.clone();
    let b = tokio::spawn(async move {
        req_json(
            &b_app,
            "POST",
            "/api/account/integrations/shipping/rates",
            Some(&b_cookie),
            Some(json!({
                "originCountry":"CN","originPostalCode":"528000","destinationCountry":"US","destinationPostalCode":"90001","weight":1.0,"providers":["fedex"],"customsDeclaration":b_declaration
            })),
        )
        .await
        .0
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while counters.fedex_blocked_quotes.load(Ordering::SeqCst) != 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("both independent quote slots reached mock");
    let (st, headers, busy) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        req_json(&app, "POST", quote_path, cookie, Some(quote_body.clone())),
    )
    .await
    .expect("busy quote rejected without waiting");
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(busy["error"], "shipping_quote_busy");
    assert_eq!(headers[header::RETRY_AFTER], "2");
    assert_eq!(counters.fedex_blocked_quotes.load(Ordering::SeqCst), 2);
    *counters.fedex_quote_barrier.lock().await = None;
    barrier.wait().await;
    assert_eq!(a.await.unwrap(), StatusCode::OK);
    assert_eq!(b.await.unwrap(), StatusCode::OK);
    // Quote permit releases even on request completion; remaining tests use
    // both handlers normally after the forced burst.

    // The integration trial shares strict parcel validation with the new tool.
    let ups_calls_before_invalid = counters.ups_rate_calls.load(Ordering::SeqCst);
    assert_eq!(req_json(&app,"POST","/api/account/integrations/shipping/rates",cookie,Some(json!({"originCountry":"CN","originPostalCode":"518000","destinationCountry":"US","destinationPostalCode":"90001","weight":1.2,"length":20,"providers":["ups"]}))).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        counters.ups_rate_calls.load(Ordering::SeqCst),
        ups_calls_before_invalid
    );

    // Partial failure / missing amount (must NOT write 0) + RMB -> CNY
    counters.ups_missing_amount.store(true, Ordering::SeqCst);
    let (st, _, rates_res) = req_json(
        &app,
        "POST",
        "/api/account/integrations/shipping/rates",
        cookie,
        Some(json!({
            "originCountry": "CN",
            "originPostalCode": "518000",
            "destinationCountry": "US",
            "destinationPostalCode": "90001",
            "weight": 1.2,
            "weightUnit": "kg"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let carriers = rates_res["carriers"].as_array().unwrap();
    assert_eq!(carriers.len(), 3);
    let ups_q = carriers.iter().find(|c| c["providerId"] == "ups").unwrap();
    assert_eq!(
        ups_q["success"], false,
        "unpriceable UPS response must not report success"
    );
    assert!(
        ups_q["quotes"][0]["totalAmount"].is_null(),
        "missing amount must stay null, never 0"
    );
    let yuntu_q = carriers
        .iter()
        .find(|c| c["providerId"] == "yuntu")
        .unwrap();
    assert_eq!(yuntu_q["quotes"][0]["currency"], "CNY");
    assert_eq!(yuntu_q["quotes"][0]["totalAmount"], "97.50");
    assert!(
        yuntu_q["warning"]
            .as_str()
            .is_some_and(|v| v.contains("始发"))
    );

    // FedEx token cache reused across second call
    let oauth_before = counters.fedex_oauth_calls.load(Ordering::SeqCst);
    let (st, _, reuse) = req_json(
        &app,
        "POST",
        "/api/account/integrations/shipping/rates",
        cookie,
        Some(json!({"originCountry": "CN", "originPostalCode":"528000", "destinationCountry": "US", "destinationPostalCode":"90001", "weight": 1.0, "providers": ["fedex"],"customsDeclaration":declaration})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(reuse["carriers"][0]["success"], true);
    assert_eq!(
        counters.fedex_oauth_calls.load(Ordering::SeqCst),
        oauth_before
    );

    // Disable UPS -> server blocks UPS outbound call
    let (st, _, _) = req_json(
        &app,
        "PATCH",
        "/api/account/integrations/ups/enabled",
        cookie,
        Some(json!({"enabled": false, "revision": ups_saved["revision"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ups_calls_before = counters.ups_rate_calls.load(Ordering::SeqCst);
    let (st, _, blocked_res) = req_json(
        &app,
        "POST",
        "/api/account/integrations/shipping/rates",
        cookie,
        Some(json!({"originCountry": "CN", "originPostalCode":"528000", "destinationCountry": "US", "destinationPostalCode":"90001", "weight": 1.0, "providers": ["ups", "fedex"],"customsDeclaration":declaration})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        counters.ups_rate_calls.load(Ordering::SeqCst),
        ups_calls_before
    );
    let blocked_ups = blocked_res["carriers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["providerId"] == "ups")
        .unwrap();
    assert_eq!(blocked_ups["success"], false);

    // A disabled carrier cannot be called even through the separate tool.
    let mut request = quote_body.clone();
    request["providers"] = json!(["ups", "fedex"]);
    let (st, _, result) = req_json(&app, "POST", quote_path, cookie, Some(request)).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        result["carriers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["providerId"] == "ups" && v["success"] == false)
    );
    assert_eq!(
        counters.ups_rate_calls.load(Ordering::SeqCst),
        ups_calls_before
    );
    // Switching to a valid US origin leaves FedEx eligible but blocks YunTu.
    let (st, _, us_origin) = req_json(&app, "PATCH", settings_path, cookie, Some(json!({
        "enabled":true,"originCountry":"US","originPostalCode":"10001","originCity":"New York","originStateProvince":"NY","revision":enabled["revision"]
    }))).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(us_origin["effectiveEnabled"], true);
    assert_eq!(
        req_json(
            &app,
            "PATCH",
            settings_path,
            cookie,
            Some(json!({
                "enabled":true,"originPostalCode":null,"revision":us_origin["revision"]
            }))
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        req_json(
            &app,
            "PATCH",
            settings_path,
            cookie,
            Some(json!({
                "enabled":true,"originStateProvince":null,"revision":us_origin["revision"]
            }))
        )
        .await
        .0,
        StatusCode::OK
    );
    // User intent is retained but effective capability disappears as soon as
    // the last origin-compatible connection is disabled, even with another
    // enabled connection (YunTu) that cannot support the configured origin.
    for id in ["fedex", "yuntu"] {
        let path = format!("/api/account/integrations/{id}");
        let (st, _, c) = req_json(&app, "GET", &path, cookie, None).await;
        assert_eq!(st, StatusCode::OK);
        let (st, _, _) = req_json(
            &app,
            "PATCH",
            &format!("{path}/enabled"),
            cookie,
            Some(json!({"enabled":false,"revision":c["revision"]})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        if id == "fedex" {
            let (st, _, config) = req_json(&app, "GET", settings_path, cookie, None).await;
            assert_eq!(st, StatusCode::OK);
            assert_eq!(config["enabled"], true);
            assert_eq!(config["available"], true);
            assert_eq!(config["effectiveEnabled"], false);
            assert_eq!(config["availableProviders"].as_array().unwrap().len(), 1);
            let (st, _, blocked) =
                req_json(&app, "POST", quote_path, cookie, Some(quote_body.clone())).await;
            assert_eq!(st, StatusCode::CONFLICT);
            assert_eq!(blocked["error"], "shipping_tool_origin_unavailable");
            let (st, _, rejected) = req_json(
                &app,
                "PATCH",
                settings_path,
                cookie,
                Some(json!({"enabled":true,"revision":config["revision"]})),
            )
            .await;
            assert_eq!(st, StatusCode::CONFLICT);
            assert_eq!(rejected["error"], "shipping_tool_origin_unavailable");
        }
    }
    let (st, _, settings_after_disconnect) =
        req_json(&app, "GET", settings_path, cookie, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(settings_after_disconnect["enabled"], true);
    assert_eq!(settings_after_disconnect["available"], false);
    assert_eq!(settings_after_disconnect["effectiveEnabled"], false);
    assert_eq!(
        req_json(&app, "POST", quote_path, cookie, Some(quote_body))
            .await
            .0,
        StatusCode::CONFLICT
    );

    // 6. Lifecycle includes existing + all 8 new providers without regression
    let (st, _, lc_res) = req_json(
        &app,
        "GET",
        "/api/account/integrations/lifecycle",
        cookie,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let ids: Vec<&str> = lc_res["integrations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["providerId"].as_str().unwrap())
        .collect();
    for expected in [
        "gmail",
        "zernio",
        "wechat-bot",
        "openai-codex",
        "vaultwarden",
        "frankfurter",
        "google-translate",
        "amazon-sp-api",
        "amazon-ads",
        "etsy",
        "medusa",
        "fedex",
        "ups",
        "yuntu",
    ] {
        assert!(ids.contains(&expected), "missing {expected} in lifecycle");
    }

    // Ordinary saves of paused services retain disabled state without upstream work.
    let before_calls = (
        counters.lwa_calls.load(Ordering::SeqCst),
        counters.medusa_store_calls.load(Ordering::SeqCst),
        counters.fedex_oauth_calls.load(Ordering::SeqCst),
    );
    for (provider, mut edit) in [
        (
            "amazon-sp-api",
            json!({"region":"fe","clientId":"amzn1.sp.client"}),
        ),
        (
            "amazon-ads",
            json!({"region":"na","clientId":"amzn1.ads.client","refreshToken":"changed-while-paused"}),
        ),
        ("medusa", json!({"baseUrl":"https://shop.example.com"})),
        (
            "fedex",
            json!({"environment":"sandbox","accountNumber":"123456789"}),
        ),
    ] {
        let config_path = format!("/api/account/integrations/{provider}");
        let (_, _, config) = req_json(&app, "GET", &config_path, cookie, None).await;
        let revision = if config["enabled"] == true {
            let (st, _, disabled) = req_json(
                &app,
                "PATCH",
                &format!("{config_path}/enabled"),
                cookie,
                Some(json!({"enabled":false,"revision":config["revision"]})),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{provider}");
            disabled["integration"]["revision"].clone()
        } else {
            config["revision"].clone()
        };
        edit["revision"] = revision;
        let (st, _, saved) = req_json(&app, "PUT", &config_path, cookie, Some(edit)).await;
        assert_eq!(st, StatusCode::OK, "{provider}: {saved}");
        assert_eq!(saved["enabled"], false);
    }
    assert_eq!(
        before_calls,
        (
            counters.lwa_calls.load(Ordering::SeqCst),
            counters.medusa_store_calls.load(Ordering::SeqCst),
            counters.fedex_oauth_calls.load(Ordering::SeqCst),
        )
    );

    // Switch the isolated mock integrations to explicit production credentials.
    // Sandbox prices must not populate reusable production-rate snapshots.
    for (provider, mut edit) in [
        (
            "ups",
            json!({"environment":"production","accountNumber":"987654","clientId":"ups-prod-cid","clientSecret":"ups-prod-secret"}),
        ),
        (
            "yuntu",
            json!({"environment":"production","appId":"yt-prod-app","appSecret":"yt-prod-secret"}),
        ),
    ] {
        let path = format!("/api/account/integrations/{provider}");
        let (_, _, config) = req_json(&app, "GET", &path, cookie, None).await;
        edit["revision"] = config["revision"].clone();
        let (st, _, saved) = req_json(&app, "PUT", &path, cookie, Some(edit)).await;
        assert_eq!(st, StatusCode::OK, "{provider}: {saved}");
        let (st, _, _) = req_json(
            &app,
            "PATCH",
            &format!("{path}/enabled"),
            cookie,
            Some(json!({"enabled":true,"revision":saved["revision"]})),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }
    let (_, _, settings) = req_json(&app, "GET", settings_path, cookie, None).await;
    let (st, _, settings) = req_json(
        &app, "PATCH", settings_path, cookie,
        Some(json!({"enabled":true,"originCountry":"CN","originPostalCode":"518000","originCity":null,"originStateProvince":null,"revision":settings["revision"]})),
    ).await;
    assert_eq!(st, StatusCode::OK);
    let mut rate = json!({"destinationCountry":"US","destinationPostalCode":"90001","weight":1.25,"providers":["ups","yuntu"]});
    let calls = counters.ups_rate_calls.load(Ordering::SeqCst);
    counters.ups_missing_amount.store(false, Ordering::SeqCst);
    let (st, _, first) = req_json(&app, "POST", quote_path, cookie, Some(rate.clone())).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(counters.ups_rate_calls.load(Ordering::SeqCst), calls + 1);
    assert_eq!(first["snapshot"]["hit"], false);
    let captured =
        chrono::DateTime::parse_from_rfc3339(first["snapshot"]["capturedAt"].as_str().unwrap())
            .unwrap();
    let expires =
        chrono::DateTime::parse_from_rfc3339(first["snapshot"]["expiresAt"].as_str().unwrap())
            .unwrap();
    assert_eq!(expires - captured, chrono::Duration::hours(1));
    assert!(
        first["carriers"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["success"] == true)
    );

    let mut reordered = rate.clone();
    reordered["providers"] = json!(["YUNTU", " UPS ", "ups"]);
    reordered["destinationCountry"] = json!("us");
    reordered["destinationPostalCode"] = json!(" 90001 ");
    let (_, _, cached) = req_json(&app, "POST", quote_path, cookie, Some(reordered)).await;
    assert_eq!(cached["snapshot"]["hit"], true);
    assert_eq!(
        cached["snapshot"]["capturedAt"],
        first["snapshot"]["capturedAt"]
    );
    assert_eq!(cached["carriers"], first["carriers"]);
    assert_eq!(counters.ups_rate_calls.load(Ordering::SeqCst), calls + 1);
    assert_eq!(
        req_json(&app, "POST", quote_path, None, Some(rate.clone()))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );

    // Partial refresh remains visibly unsuccessful, but a later normal request
    // may still use the earlier good quote before its one-hour expiration.
    counters.ups_missing_amount.store(true, Ordering::SeqCst);
    rate["forceRefresh"] = json!(true);
    let (_, _, partial) = req_json(&app, "POST", quote_path, cookie, Some(rate.clone())).await;
    assert!(partial.get("snapshot").is_none());
    assert_eq!(partial["carriers"][0]["success"], false);
    assert_eq!(counters.ups_rate_calls.load(Ordering::SeqCst), calls + 2);
    rate["forceRefresh"] = json!(false);
    let (_, _, again) = req_json(&app, "POST", quote_path, cookie, Some(rate.clone())).await;
    assert_eq!(again["snapshot"]["hit"], true);
    assert_eq!(
        again["snapshot"]["capturedAt"],
        first["snapshot"]["capturedAt"]
    );

    let mut failed_key = rate.clone();
    failed_key["weight"] = json!(1.26);
    for i in 3..=4 {
        let (_, _, response) =
            req_json(&app, "POST", quote_path, cookie, Some(failed_key.clone())).await;
        assert!(response.get("snapshot").is_none());
        assert_eq!(counters.ups_rate_calls.load(Ordering::SeqCst), calls + i);
    }
    counters.ups_missing_amount.store(false, Ordering::SeqCst);
    rate["forceRefresh"] = json!(true);
    let (_, _, refreshed) = req_json(&app, "POST", quote_path, cookie, Some(rate.clone())).await;
    assert_eq!(refreshed["snapshot"]["hit"], false);
    assert_eq!(counters.ups_rate_calls.load(Ordering::SeqCst), calls + 5);

    // A changed credential revision invalidates the snapshot even when every
    // quote input stays identical. No credential is returned in its metadata.
    let ups_path = "/api/account/integrations/ups";
    let (_, _, config) = req_json(&app, "GET", ups_path, cookie, None).await;
    let (st, _, _) = req_json(
        &app,
        "PUT",
        ups_path,
        cookie,
        Some(json!({
            "environment":"production","accountNumber":"987654","clientId":"ups-prod-cid",
            "clientSecret":"ups-rotated-secret","revision":config["revision"]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    rate["forceRefresh"] = json!(false);
    let (_, _, after_revision) =
        req_json(&app, "POST", quote_path, cookie, Some(rate.clone())).await;
    assert_eq!(after_revision["snapshot"]["hit"], false);
    assert_eq!(counters.ups_rate_calls.load(Ordering::SeqCst), calls + 6);
    assert_eq!(after_revision["snapshot"].as_object().unwrap().len(), 3);

    // Feature switch is authoritative even for a previously cached request.
    let (st, _, _) = req_json(
        &app,
        "PATCH",
        settings_path,
        cookie,
        Some(json!({"enabled":false,"revision":settings["revision"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        req_json(&app, "POST", quote_path, cookie, Some(rate))
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(counters.ups_rate_calls.load(Ordering::SeqCst), calls + 6);

    mock_task.abort();
}
