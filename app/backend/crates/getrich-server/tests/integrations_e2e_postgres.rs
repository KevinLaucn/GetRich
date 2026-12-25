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
    ups_missing_amount: AtomicBool,
    ups_rate_calls: AtomicUsize,
    fedex_oauth_calls: AtomicUsize,
    etsy_refresh_calls: AtomicUsize,
    etsy_refresh_rate_limited: AtomicBool,
    medusa_store_calls: AtomicUsize,
    ads_profiles_unavailable: AtomicBool,
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture"]
async fn translate_commerce_and_shipping_e2e_postgres() {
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
            post(|body: String| async move {
                if body.contains("grant_type=authorization_code") {
                    return (
                        StatusCode::OK,
                        Json(json!({"access_token": "lwa-ads-access", "refresh_token": "lwa-ads-refresh"})),
                    );
                }
                if body.contains("sp-refresh-ok") || body.contains("lwa-ads-refresh") {
                    return (StatusCode::OK, Json(json!({"access_token": "lwa-access-ok"})));
                }
                (StatusCode::UNAUTHORIZED, Json(json!({"error": "invalid_client"})))
            }),
        )
        // Amazon SP-API
        .route(
            "/sellers/v1/marketplaceParticipations",
            get(|headers: HeaderMap| async move {
                let token = headers.get("x-amz-access-token").and_then(|v| v.to_str().ok()).unwrap_or("");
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
            post(|| async move {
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
    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let store = IntegrationSettingsStore::new(pool.clone(), crypto);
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
        crypto: None,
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
        gmail_oauth_states: Mutex::default(),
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
    });
    let app = build_router(state.clone());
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
    let redemption = json!({"origin":fixture_url,"challenge":challenge["challenge"]});
    let (status, headers, secret) = unlock(&app, cookie, ORIGIN, true, redemption.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert_eq!(secret["masterPassword"], fixture_password);
    assert_eq!(secret["email"], fixture_email);
    assert_eq!(
        unlock(&app, cookie, ORIGIN, true, redemption).await.0,
        StatusCode::CONFLICT
    );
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
        })
        .await
        .unwrap()
        .unwrap();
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
    admin
        .store
        .write_vaultwarden(VaultwardenWrite {
            expected: Some(newrev),
            origin: fixture_url,
            enabled: false,
            verified_version: Some("1.38.0"),
            owner: email,
            vault_email: Some(fixture_email),
            master_password: None,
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
            json!({"origin":fixture_url,"challenge":null})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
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

    // Disable keeps credentials and blocks translate calls
    let (st, _, _) = req_json(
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
    let (cb_st, cb_hdrs) = req_get_raw(
        &app,
        &format!("/api/integrations/amazon-ads/callback?code=ads-code-1&state={ads_state}"),
        Some(&combined_cookie),
    )
    .await;
    assert_eq!(cb_st, StatusCode::FOUND);
    assert!(
        cb_hdrs[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("oauth=connected")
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

    // 5. Shipping (FedEx, UPS, YunTu)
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
        Some(json!({"environment": "sandbox", "appId": "yt-app", "appSecret": "yt-sec"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Partial failure / missing amount (must NOT write 0) + RMB -> CNY
    counters.ups_missing_amount.store(true, Ordering::SeqCst);
    let (st, _, rates_res) = req_json(
        &app,
        "POST",
        "/api/account/integrations/shipping/rates",
        cookie,
        Some(json!({
            "originCountry": "CN",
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

    // FedEx token cache reused across second call
    let oauth_before = counters.fedex_oauth_calls.load(Ordering::SeqCst);
    let (st, _, _) = req_json(
        &app,
        "POST",
        "/api/account/integrations/shipping/rates",
        cookie,
        Some(json!({"originCountry": "CN", "destinationCountry": "US", "weight": 1.0, "providers": ["fedex"]})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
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
        Some(json!({"originCountry": "CN", "destinationCountry": "US", "weight": 1.0, "providers": ["ups", "fedex"]})),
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

    mock_task.abort();
}
