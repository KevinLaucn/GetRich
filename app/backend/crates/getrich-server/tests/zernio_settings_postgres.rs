#[path = "zernio_settings_postgres/chat_avatar.rs"]
mod chat_avatar;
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
    // A full page includes 50 scoped connection records.
    let max_bytes = if path == "/api/account/chat/connections/conversations" {
        64 * 1024
    } else {
        24 * 1024
    };
    let body = to_bytes(result.into_body(), max_bytes)
        .await
        .unwrap_or_else(|error| panic!("{method} {path} ({status}): {error}"));
    let value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    (status, value)
}

// Exercise the same minimal revisioned writes as the channel cards. A pause
// must not replace a saved grant or make the next webhook appear verified.
async fn verify_meta_switch(
    app: &Router,
    cookie: Option<&str>,
    channel: &str,
    paused_event: impl std::future::Future<Output = StatusCode>,
) -> uuid::Uuid {
    let path = format!("/api/account/integrations/meta/{channel}/configuration");
    let start = format!("/api/account/integrations/meta/{channel}/oauth/start");
    let (status, original) = request(app, "GET", &path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(original["configured"], true);
    assert_eq!(original["hasAccessToken"], true);
    assert_eq!(original["enabled"], true);
    assert_eq!(
        original["oauthCallbackUrl"],
        format!("{ORIGIN}/api/account/integrations/meta/{channel}/oauth/callback")
    );
    let update = |enabled: bool, revision: Value| {
        request(
            app,
            "PUT",
            &path,
            cookie,
            ORIGIN,
            json!({
                "enabled": enabled, "expectedRevision": revision
            }),
        )
    };
    let (status, paused) = update(false, original["revision"].clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(paused["enabled"], false);
    assert_eq!(paused["hasAccessToken"], true);
    assert_eq!(paused["connectedAccounts"], 0);
    assert_eq!(paused_event.await, StatusCode::UNAUTHORIZED);
    let (status, _) = request(app, "GET", &start, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = update(true, original["revision"].clone()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, restored) = update(true, paused["revision"].clone()).await;
    assert_eq!(status, StatusCode::OK);
    let (status, saved) = request(app, "GET", &path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved, restored);
    assert_ne!(saved["revision"], original["revision"]);
    let mut expected = original;
    expected["revision"] = saved["revision"].clone();
    assert_eq!(saved, expected);
    // Verify the login URL but never navigate to a real provider.
    let (status, result) = request(app, "GET", &start, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let login = Url::parse(result["authorizeUrl"].as_str().unwrap()).unwrap();
    let params: HashMap<_, _> = login.query_pairs().collect();
    assert_eq!(login.host_str(), Some("www.facebook.com"));
    assert_eq!(
        params["redirect_uri"],
        saved["oauthCallbackUrl"].as_str().unwrap()
    );
    assert_eq!(params["response_type"], "code");
    if channel == "instagram" {
        assert_eq!(params["config_id"], "777");
        assert!(!params.contains_key("scope"));
    } else {
        assert!(params["scope"].contains("pages_messaging"));
    }
    uuid::Uuid::parse_str(saved["revision"].as_str().unwrap()).unwrap()
}

async fn verify_social_storage(
    app: &Router,
    cookie: Option<&str>,
    pool: &sqlx::PgPool,
    c: &getrich_core::chat::ChannelConnection,
    state: &AppState,
    revision: uuid::Uuid,
) {
    use getrich_db::chat::media;
    let id = sqlx::query_scalar::<_, uuid::Uuid>(
        "SELECT id FROM facai.chat_attachments
        WHERE connection_id=$1 AND thread_key='403'",
    )
    .bind(c.connection_id)
    .fetch_one(pool)
    .await
    .unwrap();
    let first = media::claim(pool, Some((c, id))).await.unwrap().unwrap();
    assert!(media::claim(pool, Some((c, id))).await.unwrap().is_none());
    media::retry(pool, &first).await.unwrap();
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT next_fetch_at>now() AND fetch_lease IS NULL
        FROM facai.chat_attachments WHERE id=$1"
        )
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
    );
    sqlx::query(
        "UPDATE facai.chat_attachments SET next_fetch_at=now()-interval '2 days' WHERE id=$1",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
    let job = media::claim(pool, None).await.unwrap().unwrap();
    assert_eq!(job.id, id);
    let file = media::for_read(pool, c, id, None).await.unwrap();
    assert!(!file.sealed.as_ref().unwrap().contains("fbcdn"));
    // Supply synthetic origin bytes. Inspect, PUT, publication and download
    // use the real Chat Core path with no external CDN access.
    use getrich_server::chat::media::persist_remote;
    let bytes = bytes::Bytes::from_static(b"synthetic social file");
    assert!(
        persist_remote(state, c, Some(revision), &first, bytes.clone())
            .await
            .is_err()
    );
    persist_remote(state, c, Some(revision), &job, bytes.clone())
        .await
        .unwrap();
    let file = media::for_read(pool, c, id, None).await.unwrap();
    assert_eq!(
        file.key,
        format!("chat/instagram/attachments/{}.txt", id.simple())
    );
    let photo_id = sqlx::query_scalar::<_, uuid::Uuid>(
        "SELECT id FROM facai.chat_attachments WHERE connection_id=$1 AND thread_key='406'",
    )
    .bind(c.connection_id)
    .fetch_one(pool)
    .await
    .unwrap();
    let photo_job = media::claim(pool, Some((c, photo_id)))
        .await
        .unwrap()
        .unwrap();
    let mut photo = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(8, 8)
        .write_to(&mut photo, image::ImageFormat::Png)
        .unwrap();
    persist_remote(
        state,
        c,
        Some(revision),
        &photo_job,
        photo.into_inner().into(),
    )
    .await
    .unwrap();
    assert_eq!(
        media::for_read(pool, c, photo_id, None).await.unwrap().key,
        format!("chat/instagram/media/{}.png", photo_id.simple())
    );
    assert!(media::claim(pool, Some((c, id))).await.unwrap().is_none());
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT expires_at='infinity' AND sealed_source IS NULL
        FROM facai.chat_attachments WHERE id=$1"
        )
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
    );
    let scope = format!(
        "connectionId={}&authGeneration={}&configurationRevision={}",
        c.connection_id, c.auth_generation, c.configuration_revision
    );
    let path = format!("/api/account/chat/attachments/download?{scope}&id={id}");
    let (status, body) = binary(app, &path, cookie, None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, bytes);
    let upload = format!(
        "/api/account/chat/attachments/upload?{scope}&externalThreadKey=403&filename=draft.txt"
    );
    assert_eq!(
        binary(app, &upload, cookie, None, Some("no upload while pending"))
            .await
            .0,
        StatusCode::CONFLICT
    );
}

async fn verify_media_reconnect(
    app: &Router,
    cookie: Option<&str>,
    state: &AppState,
    pool: &sqlx::PgPool,
    bindings: &mut [getrich_core::chat::ChannelConnection],
    revision: uuid::Uuid,
) {
    use getrich_db::chat::ChatConnectionStore;
    use sha2::Digest;
    let old = bindings[0].clone();
    let connections = ChatConnectionStore::new(pool.clone());
    let accounts = vec![old.provider_account_id.clone()];
    let id = sqlx::query_scalar::<_, uuid::Uuid>(
        "SELECT id FROM facai.chat_attachments WHERE connection_id=$1 AND thread_key='403'",
    )
    .bind(old.connection_id)
    .fetch_one(pool)
    .await
    .unwrap();
    let download = |c: &getrich_core::chat::ChannelConnection| {
        format!(
            "/api/account/chat/attachments/download?connectionId={}&authGeneration={}&configurationRevision={}&id={id}",
            c.connection_id, c.auth_generation, c.configuration_revision
        )
    };
    let old_path = download(&old);
    for enabled in [false, true] {
        let mut tx = pool.begin().await.unwrap();
        ChatConnectionStore::toggle_meta_accounts_within_tx(
            &mut tx,
            old.workspace_id,
            "meta-instagram",
            &accounts,
            enabled,
        )
        .await
        .unwrap();
        if enabled {
            ChatConnectionStore::rotate_instagram_accounts_within_tx(
                &mut tx,
                old.workspace_id,
                &accounts,
            )
            .await
            .unwrap();
        }
        tx.commit().await.unwrap();
        getrich_server::chat::media::cleanup(state).await.unwrap();
        assert!(
            !binary(app, &old_path, cookie, None, None)
                .await
                .0
                .is_success()
        );
        let current = connections
            .get_by_id(old.workspace_id, old.connection_id)
            .await
            .unwrap()
            .unwrap();
        let response = binary(app, &download(&current), cookie, None, None).await;
        if enabled {
            assert_ne!(current.auth_generation, old.auth_generation);
            assert_eq!(response.0, StatusCode::OK);
            assert_eq!(response.1, "synthetic social file");
            bindings[0] = current;
        } else {
            assert!(!response.0.is_success());
        }
    }
    assert_eq!(
        binary(app, &download(&bindings[1]), cookie, None, None)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    // The new generation gets its own cursor. The older page is served from
    // PostgreSQL and still links the original file without a fresh Graph URL.
    let c = &bindings[0];
    let first = getrich_db::chat::instagram::history(
        pool,
        state.crypto.as_ref().unwrap(),
        c,
        "403",
        None,
        1,
    )
    .await
    .unwrap();
    let digest = hex::encode(Sha256::digest(format!(
        "{}:{}:{}:{}:cursor:Some({revision}):messages:403:1",
        c.workspace_id, c.connection_id, c.auth_generation, c.configuration_revision
    )));
    let mut next = first.next_cursor;
    let mut found = false;
    for _ in 0..2 {
        let Some(cursor) = next.take() else { break };
        let cursor = if cursor.starts_with("chat:cursor:") {
            cursor
        } else {
            format!("chat:cursor:{}:{cursor}", &digest[..32])
        };
        let (status,page)=request(app,"POST","/api/account/chat/connections/messages",cookie,ORIGIN,
            json!({"connectionId":c.connection_id,"configurationRevision":c.configuration_revision,"authGeneration":c.auth_generation,
                "externalThreadKey":"403","limit":1,"cursor":cursor})).await;
        assert_eq!(status, StatusCode::OK, "{page}");
        if page["items"][0]["externalMessageId"] == "gap-photo" {
            assert_eq!(page["items"][0]["attachments"][0]["id"], id.to_string());
            assert!(!page.to_string().contains("fbcdn"));
            found = true;
        }
        next = page["nextCursor"].as_str().map(str::to_owned);
    }
    assert!(found);
    let mut page = getrich_db::chat::instagram::history(
        pool,
        state.crypto.as_ref().unwrap(),
        c,
        "406",
        None,
        10,
    )
    .await
    .unwrap();
    let message = page
        .items
        .iter_mut()
        .find(|m| m.external_message_id == "gap-photo")
        .unwrap();
    let message = std::slice::from_mut(message);
    getrich_server::chat::media::history(state, c, "406", message)
        .await
        .unwrap();
    assert_eq!(message[0].attachments[0].media_type, "image/png");
    let file = uuid::Uuid::parse_str(&message[0].attachments[0].id).unwrap();
    message[0].deleted = true;
    getrich_db::chat::instagram::sync_history(
        pool,
        state.crypto.as_ref().unwrap(),
        c,
        "406",
        message,
    )
    .await
    .unwrap();
    assert!(
        getrich_db::chat::media::for_read(pool, c, file, None)
            .await
            .is_err()
    );
}

async fn verify_instagram_repair(
    state: &AppState,
    pool: &sqlx::PgPool,
    conn: &getrich_core::chat::ChannelConnection,
) {
    use getrich_db::chat::{ChatConnectionStore, instagram};
    use getrich_integrations::meta::MetaInstagramChatAdapter;
    use getrich_server::chat::service::ChatCoreService;
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    let graph = Router::new().route("/{version}/300/conversations",
        get(move |Query(q):Query<HashMap<String,String>>, headers:HeaderMap| {
            let call = observed.fetch_add(1,Ordering::SeqCst);
            async move {
                assert_eq!(headers[header::AUTHORIZATION],"Bearer fixture-1");
                assert_eq!(q["platform"],"instagram");
                assert!(q["fields"].contains("messages.limit(20)"));
                assert!(q["fields"].contains("attachments"));
                assert_eq!(q["limit"],"10");
                let expected = [None, Some("two"),Some("three"),None,Some("four")];
                assert_eq!(q.get("after").map(String::as_str),expected[call]);
                let timestamp = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%z").to_string();
                let row = |account:&str, peer:&str, updated:&str| json!({
                    "id":"thread","updated_time":updated,
                    "participants":{"data":[{"id":account},{"id":peer}]},
                    "messages":{"data":[
                        {"id":"gap-in","from":{"id":peer},"message":"missed incoming","created_time":updated},
                        {"id":"gap-photo","from":{"id":peer},"created_time":"2020-01-01T00:00:00Z",
                         "attachments":{"data":[{"image_data":{"url":"https://scontent.fbcdn.net/image?id=private"}}]}},
                        {"message":"malformed sibling without id"},
                        {"id":"gap-out","from":{"id":account},"message":"missed echo","created_time":updated},
                        {"id":"wrong-sender","from":{"id":"909"},"message":"invalid","created_time":updated},
                        {"id":"no-detail"}
                    ]}
                });
                let (data, after) = match call {
                    0 | 3 => (json!([row("301","404",&timestamp)]), Some("two")),
                    1 => (json!([row("300","403",&timestamp),row("300","405","2001-01-01T00:00:00Z")]),Some("three")),
                    2 => (json!([row("300","403",&timestamp)]),Some("four")),
                    _ => (json!([row("300","406",&timestamp)]),None),
                };
                Json(json!({"data":data,"paging":{"next":"https://example.invalid/ignored","cursors":{"after":after}}}))
            }
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let adapter =
        MetaInstagramChatAdapter::new(Some(format!("http://{}", listener.local_addr().unwrap())))
            .unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, graph).await.unwrap() });
    let service = ChatCoreService::new(state);
    let store = ChatConnectionStore::new(pool.clone());
    let crypto = state.crypto.as_ref().unwrap();
    let mut resume = None;
    for pass in 1..=2 {
        resume = service
            .reconcile_instagram(conn, &adapter, resume.as_deref())
            .await
            .unwrap();
        assert_eq!(resume.is_some(), pass == 1);
        let current = store
            .get_by_id(conn.workspace_id, conn.connection_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            current.connection_state,
            getrich_core::chat::ConnectionState::PendingVerification
        );
        assert_eq!(current.change_revision, conn.change_revision + pass);
        let fourth = instagram::history(pool, crypto, &current, "406", None, 50)
            .await
            .unwrap();
        assert_eq!(fourth.items.len(), if pass == 1 { 0 } else { 3 });
        let messages = instagram::history(pool, crypto, &current, "403", None, 50)
            .await
            .unwrap();
        assert_eq!(messages.items.len(), 3);
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM facai.chat_attachments
          WHERE connection_id=$1 AND thread_key='403' AND sealed_source IS NOT NULL"
            )
            .bind(conn.connection_id)
            .fetch_one(pool)
            .await
            .unwrap(),
            1
        );
        assert!(messages.items.iter().all(|m| !m.can_quote));
        for peer in ["404", "405"] {
            assert!(
                instagram::history(pool, crypto, &current, peer, None, 50)
                    .await
                    .unwrap()
                    .items
                    .is_empty()
            );
        }
    }
    let mut stale = conn.clone();
    stale.auth_generation = uuid::Uuid::new_v4();
    assert!(
        service
            .reconcile_instagram(&stale, &adapter, None)
            .await
            .is_err()
    );
    assert_eq!(calls.load(Ordering::SeqCst), 5);
    task.abort();
}

async fn verify_instagram_history(
    app: &Router,
    cookie: Option<&str>,
    revision: uuid::Uuid,
    pool: &sqlx::PgPool,
    crypto: &CredentialCrypto,
    conn: &getrich_core::chat::ChannelConnection,
    deliver: impl AsyncFn(Value) -> StatusCode,
) {
    use getrich_core::chat::{
        MessageDeliveryStatus, MessageDirection, SendMessageCommand, SendMessageReceipt,
    };
    use getrich_db::chat::{
        ChatSendClaim, ChatSendIntent, ChatSendIntentStore, instagram::history,
        send_intents::ChatSendEffects,
    };
    use sha2::Digest;

    let history = || history(pool, crypto, conn, "401", None, 20);
    let body = format!("{}\nend", "长文本".repeat(110));
    let inbound = json!({"sender":{"id":"401"},"recipient":{"id":"300"},
        "message":{"mid":"ig-in","text":body}});
    for _ in 0..2 {
        assert_eq!(deliver(inbound.clone()).await, StatusCode::OK);
    }
    let page = history().await.unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].text, body);
    assert_eq!(page.items[0].direction, MessageDirection::Inbound);
    let snippets = sqlx::query_scalar::<_, String>(
        "SELECT preview_snippet FROM facai.notification_events
         WHERE source_account_id=$1 AND preview_snippet LIKE '长文本%'",
    )
    .bind(conn.connection_id.to_string())
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(snippets, vec!["长文本".repeat(80)]);

    let store = ChatSendIntentStore::new(pool.clone());
    let request_id = uuid::Uuid::new_v4();
    let command = SendMessageCommand {
        connection_id: conn.connection_id,
        external_thread_key: "401".into(),
        idempotency_key: request_id.to_string(),
        text: "outgoing fixture".into(),
        interaction: None,
        attachment: None,
    };
    let digest = hex::encode(Sha256::digest(command.text.as_bytes()));
    let intent = ChatSendIntent {
        workspace_id: conn.workspace_id,
        connection_id: conn.connection_id,
        auth_generation: conn.auth_generation,
        external_thread_key: &command.external_thread_key,
        request_id,
        content_digest: &digest,
    };
    let effects = || ChatSendEffects {
        instagram_transcript: Some((crypto, conn, &command)),
        ..Default::default()
    };
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Claimed
    ));
    let mut receipt = SendMessageReceipt {
        external_thread_key: "wrong-peer".into(),
        external_message_id: Some("ig-out".into()),
        delivery_status: MessageDeliveryStatus::Accepted,
    };
    // A mismatched receipt must roll back the claim update and the archive.
    assert!(
        store
            .finish_with_effects(&intent, Some(&receipt), false, effects())
            .await
            .is_err()
    );
    assert_eq!(history().await.unwrap().items.len(), 1);
    receipt.external_thread_key = command.external_thread_key.clone();
    assert!(
        store
            .finish_with_effects(&intent, Some(&receipt), false, effects())
            .await
            .unwrap()
    );
    assert!(matches!(
        store.claim(&intent).await.unwrap(),
        ChatSendClaim::Accepted(_)
    ));
    let saved = history().await.unwrap();
    let sent = saved
        .items
        .iter()
        .find(|m| m.external_message_id == "ig-out")
        .unwrap();
    assert_eq!(sent.direction, MessageDirection::Outbound);
    assert_eq!(sent.text, command.text);

    let outbound =
        |message: Value| json!({"sender":{"id":"300"},"recipient":{"id":"401"},"message":message});
    let echo = outbound(json!({"mid":"ig-out","is_echo":true,"text":command.text}));
    assert_eq!(deliver(echo).await, StatusCode::OK);
    assert_eq!(history().await.unwrap().items.len(), 2);
    // Simulate the first Graph page with the two already persisted events.
    // Exercise the real authenticated continuation without contacting Meta.
    let first = getrich_db::chat::instagram::history(pool, crypto, conn, "401", None, 1)
        .await
        .unwrap();
    let scope = hex::encode(Sha256::digest(format!(
        "{}:{}:{}:{}:cursor:Some({revision}):messages:401:1",
        conn.workspace_id, conn.connection_id, conn.auth_generation, conn.configuration_revision
    )));
    let cursor = format!(
        "chat:cursor:{}:{}",
        &scope[..32],
        first.next_cursor.unwrap()
    );
    let load = |thread: &str| {
        request(
            app,
            "POST",
            "/api/account/chat/connections/messages",
            cookie,
            ORIGIN,
            json!({"connectionId":conn.connection_id,
        "configurationRevision":conn.configuration_revision,"authGeneration":conn.auth_generation,
        "externalThreadKey":thread,"limit":1,"cursor":cursor}),
        )
    };
    let (status, page) = load("401").await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["historyEpoch"], "0");
    assert_eq!(page["hasMore"], false);
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_ne!(
        page["items"][0]["externalMessageId"],
        first.items[0].external_message_id
    );
    assert_eq!(load("402").await.0, StatusCode::CONFLICT);
    let deletion = outbound(json!({"mid":"ig-out","is_deleted":true}));
    assert_eq!(deliver(deletion).await, StatusCode::OK);
    let (status, updated) = load("401").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["historyEpoch"], "1");
    assert!(!updated.to_string().contains("outgoing fixture"));
    let remaining = history().await.unwrap();
    assert_eq!(remaining.items.len(), 1);
    assert_eq!(remaining.items[0].external_message_id, "ig-in");
    let unsend = json!({"sender":{"id":"401"},"recipient":{"id":"300"},
        "message":{"mid":"ig-in","is_deleted":true}});
    assert_eq!(deliver(unsend).await, StatusCode::OK);
    assert!(history().await.unwrap().items.is_empty());
    assert!(
        !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT FROM facai.notification_events
         WHERE source_account_id=$1 AND preview_snippet LIKE '长文本%')"
        )
        .bind(conn.connection_id.to_string())
        .fetch_one(pool)
        .await
        .unwrap()
    );
}

async fn verify_cloud_reconcile(
    app: &Router,
    cookie: Option<&str>,
    store: &IntegrationSettingsStore,
    conn: &getrich_core::chat::ChannelConnection,
    revision: uuid::Uuid,
) {
    use getrich_db::chat::{ChatSendClaim, ChatSendIntent, ChatSendIntentStore};
    use sha2::Digest;
    const PATH: &str = "/api/account/integrations/meta/whatsapp/templates/reconcile";
    let post = |body| request(app, "POST", PATH, cookie, ORIGIN, body);
    let intents = ChatSendIntentStore::new(store.pool().clone());
    let payload = json!({"name":"hello_world","language":{"code":"en_US"}});
    let digest = hex::encode(Sha256::digest(format!("whatsapp-template\0{payload}")));
    let request_id = uuid::Uuid::new_v4();
    let submit = ChatSendIntent {
        workspace_id: conn.workspace_id,
        connection_id: conn.connection_id,
        auth_generation: conn.auth_generation,
        external_thread_key: "15550123456",
        request_id,
        content_digest: &digest,
    };
    assert!(matches!(
        intents.claim_template(&submit).await.unwrap(),
        ChatSendClaim::Claimed
    ));
    assert!(intents.finish(&submit, None, false).await.unwrap());
    // Review an interrupted submit via local records, without an available Graph API.
    let mut body = json!({"message":{"name":"hello_world","language":"en_US","id":"111","values":[],
        "body":"Sample","confirmed":false,"requestId":uuid::Uuid::new_v4(),"expectedRevision":revision}});
    let (status, found) = post(body.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(found["unresolvedRequestId"], request_id.to_string());
    assert!(found["requestStatus"].is_null());
    body["message"]["name"] = "other".into();
    assert!(post(body.clone()).await.1["unresolvedRequestId"].is_null());
    body["message"]["name"] = "hello_world".into();
    body["message"]["requestId"] = json!(request_id);
    assert_eq!(post(body.clone()).await.1["requestStatus"], "uncertain");
    body["resolution"] = "user_confirmed_not_sent".into();
    assert_eq!(post(body.clone()).await.0, StatusCode::BAD_REQUEST);
    body["message"]["confirmed"] = true.into();
    let (status, result) = post(body.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(result["error"], "whatsapp_resolution_unavailable");
    sqlx::query(
        "UPDATE facai.chat_send_intents SET updated_at=clock_timestamp()-interval '61 seconds'
        WHERE workspace_id=$1 AND connection_id=$2 AND request_id=$3",
    )
    .bind(conn.workspace_id)
    .bind(conn.connection_id)
    .bind(request_id)
    .execute(store.pool())
    .await
    .unwrap();
    let (status, result) = post(body.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert!(result["unresolvedRequestId"].is_null());
    assert_eq!(result["requestStatus"], "resolved");
    assert_eq!(post(body.clone()).await.0, StatusCode::CONFLICT);
    let accepted = ChatSendIntent {
        request_id: uuid::Uuid::new_v4(),
        ..submit
    };
    assert!(matches!(
        intents.claim_template(&accepted).await.unwrap(),
        ChatSendClaim::Claimed
    ));
    let receipt = getrich_core::chat::SendMessageReceipt {
        external_thread_key: submit.external_thread_key.to_owned(),
        external_message_id: Some("wamid.accepted".into()),
        delivery_status: getrich_core::chat::MessageDeliveryStatus::Accepted,
    };
    assert!(
        intents
            .finish(&accepted, Some(&receipt), false)
            .await
            .unwrap()
    );
    // A second operator submitted identical content. Looking up the first
    // request must not offer to resolve the second operator's live request.
    let second = ChatSendIntent {
        request_id: uuid::Uuid::new_v4(),
        ..submit
    };
    assert!(matches!(
        intents.claim_template(&second).await.unwrap(),
        ChatSendClaim::Claimed
    ));
    body["resolution"] = Value::Null;
    body["message"]["confirmed"] = false.into();
    let (_, exact) = post(body.clone()).await;
    assert_eq!(exact["requestStatus"], "resolved");
    assert!(exact["unresolvedRequestId"].is_null());
    body["message"]["requestId"] = json!(accepted.request_id);
    let (_, received) = post(body.clone()).await;
    assert_eq!(received["requestStatus"], "accepted");
    assert!(received["unresolvedRequestId"].is_null());
    body["message"]["requestId"] = json!(second.request_id);
    let (_, claimed) = post(body.clone()).await;
    assert_eq!(claimed["requestStatus"], "claimed");
    assert_eq!(
        claimed["unresolvedRequestId"],
        second.request_id.to_string()
    );
    assert!(intents.finish(&second, None, true).await.unwrap());
    assert_eq!(post(body).await.1["requestStatus"], "refused");
}

async fn verify_cloud_switch(
    app: &Router,
    cookie: Option<&str>,
    store: &IntegrationSettingsStore,
    state: &AppState,
) {
    use getrich_core::chat::ChatCoreError;
    use getrich_core::chat::{AuthorizationState, ChatChannel, ChatProviderKind, ConnectionState};
    use getrich_db::{
        chat::{ChatConnectionStore, UpsertChatConnection},
        integration_settings::Provider,
    };
    use getrich_server::chat::meta_lifecycle::record_meta_request_error;
    const PATH: &str = "/api/account/integrations/meta/whatsapp/configuration";
    let (status, empty) = request(app, "GET", PATH, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty["hasCredentials"], false);
    let change = |body| request(app, "PUT", PATH, cookie, ORIGIN, body);
    let (status, paused) = change(json!({"enabled":false,"wabaId":"500","phoneId":"600",
        "appSecret":"private-fixture-secret","accessToken":"private-fixture-token",
        "verifyToken":"private-fixture-challenge","testRecipient":"+15550123456"}))
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(paused["hasCredentials"], true);
    assert_eq!(paused["testRecipient"], "15550123456");
    const VERIFY: &str = "/api/account/integrations/meta/whatsapp/verify";
    let probe = json!({"expectedRevision": paused["revision"]});
    let (status, response) = request(app, "POST", VERIFY, cookie, ORIGIN, probe.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(response["error"], "integration_disabled");
    assert_eq!(
        request(app, "POST", VERIFY, None, ORIGIN, probe).await.0,
        StatusCode::UNAUTHORIZED
    );
    let stale = json!({"expectedRevision": uuid::Uuid::new_v4()});
    assert_eq!(
        request(app, "POST", VERIFY, cookie, ORIGIN, stale).await.1["error"],
        "integration_changed"
    );
    assert!(!paused.to_string().contains("private-fixture"));
    assert_eq!(
        change(json!({"enabled":false})).await.0,
        StatusCode::CONFLICT
    );
    // Simulate the externally verified phone. No request to Meta is made.
    let (revision, mut cfg) = store
        .read::<Value>(Provider::MetaWhatsapp)
        .await
        .unwrap()
        .unwrap();
    cfg["enabled"] = true.into();
    cfg["verified"] = true.into();
    cfg["display_number"] = "+1 555 0100".into();
    let revision = store
        .write(Provider::MetaWhatsapp, Some(revision), &cfg)
        .await
        .unwrap()
        .unwrap();
    let connections = ChatConnectionStore::new(store.pool().clone());
    let workspace = connections.studio_workspace_id().await.unwrap().unwrap();
    let conn = connections
        .upsert(&UpsertChatConnection {
            workspace_id: workspace,
            account_subject: None,
            channel: ChatChannel::Whatsapp,
            provider: ChatProviderKind::Meta,
            provider_integration_ref: "meta-whatsapp",
            provider_account_id: "600",
            native_account_ref: Some("600"),
            display_name: "fixture",
            avatar_url: None,
            enabled: true,
            authorization_state: AuthorizationState::Authorized,
            connection_state: ConnectionState::PendingVerification,
        })
        .await
        .unwrap();
    let deliver = |phone: &str, padded_size: usize| {
        let mut raw=json!({"object":"whatsapp_business_account","entry":[{"id":"500","changes":[{"field":"messages","value":{
          "messaging_product":"whatsapp","metadata":{"phone_number_id":phone},
          "messages":[{"type":"text","from":"15550123456","id":"wamid.fixture","timestamp":chrono::Utc::now().timestamp().to_string(),"text":{"body":"Hello"}}]
        }}]}]}).to_string();
        // Exercise the HTTP body limit without changing the JSON payload.
        raw.extend(std::iter::repeat_n(
            ' ',
            padded_size.saturating_sub(raw.len()),
        ));
        let mut mac = Hmac::<Sha256>::new_from_slice(b"private-fixture-secret").unwrap();
        mac.update(raw.as_bytes());
        app.clone().oneshot(
            Request::post("/webhooks/meta/whatsapp")
                .header("host", HOST)
                .header("content-type", "application/json")
                .header(
                    "x-hub-signature-256",
                    format!("sha256={}", hex::encode(mac.finalize().into_bytes())),
                )
                .body(Body::from(raw))
                .unwrap(),
        )
    };
    verify_cloud_reconcile(app, cookie, store, &conn, revision).await;
    // Callback verification alone must not promote the pending phone binding.
    let challenge = app
        .clone()
        .oneshot(
            Request::get("/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=private-fixture-challenge&hub.challenge=12345")
                .header("host", HOST)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(challenge.status(), StatusCode::OK);
    assert_eq!(to_bytes(challenge.into_body(), 512).await.unwrap(), "12345");
    assert_eq!(deliver("601", 0).await.unwrap().status(), StatusCode::OK);
    const MAX_CLOUD_BYTES: usize = 3 * 1024 * 1024;
    assert_eq!(
        deliver("600", MAX_CLOUD_BYTES + 1).await.unwrap().status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        request(app, "GET", PATH, cookie, ORIGIN, Value::Null)
            .await
            .1["connected"],
        false
    );
    for size in [MAX_CLOUD_BYTES, 0] {
        assert_eq!(deliver("600", size).await.unwrap().status(), StatusCode::OK);
    }
    assert_eq!(
        request(app, "GET", PATH, cookie, ORIGIN, Value::Null)
            .await
            .1["connected"],
        true
    );
    let current = connections
        .get_by_id(workspace, conn.connection_id)
        .await
        .unwrap()
        .unwrap();
    let missing = ChatCoreError::Conflict("whatsapp_phone_missing");
    for (rev, error) in [
        (uuid::Uuid::new_v4(), &missing),
        (revision, &ChatCoreError::UpstreamUnavailable),
        (revision, &ChatCoreError::InvalidTarget),
    ] {
        record_meta_request_error(state, &current, Some(rev), error).await;
        assert_eq!(
            request(app, "GET", PATH, cookie, ORIGIN, Value::Null)
                .await
                .1["connected"],
            true
        );
    }
    record_meta_request_error(state, &current, Some(revision), &missing).await;
    let (_, invalid) = request(app, "GET", PATH, cookie, ORIGIN, Value::Null).await;
    assert_eq!(invalid["enabled"], true);
    assert_eq!(invalid["verified"], false);
    assert_eq!(invalid["connected"], false);
    let (status, paused) = change(json!({"expectedRevision":revision,"enabled":false})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(paused["connected"], false);
    assert_eq!(paused["hasCredentials"], true);
    assert_eq!(
        deliver("600", 0).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(
            app,
            "POST",
            "/api/account/integrations/meta/whatsapp/templates/list",
            cookie,
            ORIGIN,
            json!({"expectedRevision":paused["revision"]})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let (status, cleared) =
        change(json!({"expectedRevision":paused["revision"],"enabled":false,"disconnect":true}))
            .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["hasCredentials"], false);
    let count:i64=sqlx::query_scalar("SELECT COUNT(*) FROM facai.chat_messages WHERE connection_id=$1 AND external_id='wamid.fixture'")
        .bind(conn.connection_id).fetch_one(store.pool()).await.unwrap();
    assert_eq!(count, 1);
}

async fn verify_threads_switch(app: &Router, cookie: Option<&str>) {
    let path = "/api/account/integrations/meta/threads/configuration";
    let start = "/api/account/integrations/meta/threads/oauth/start";
    let (status, original) = request(app, "GET", path, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(original["username"], "threads_fixture");
    assert_eq!(original["needsReauthorization"], false);
    assert!(!original.to_string().contains("private-fixture"));
    let toggle = |enabled, revision: Value| {
        request(
            app,
            "PUT",
            path,
            cookie,
            ORIGIN,
            json!({
                "enabled":enabled, "appId":"123", "expectedRevision":revision
            }),
        )
    };
    let (status, paused) = toggle(false, original["revision"].clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(paused["enabled"], false);
    assert_eq!(paused["username"], original["username"]);
    assert_eq!(
        request(app, "GET", start, cookie, ORIGIN, Value::Null)
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(
            app,
            "POST",
            "/api/account/integrations/meta/threads/refresh",
            cookie,
            ORIGIN,
            json!({"expectedRevision":paused["revision"]})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        toggle(true, original["revision"].clone()).await.0,
        StatusCode::CONFLICT
    );
    let (status, resumed) = toggle(true, paused["revision"].clone()).await;
    assert_eq!(status, StatusCode::OK);
    let mut expected = original;
    expected["revision"] = resumed["revision"].clone();
    assert_eq!(resumed, expected);
    let (status, response) = request(app, "GET", start, cookie, ORIGIN, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let url = Url::parse(response["authorizeUrl"].as_str().unwrap()).unwrap();
    assert_eq!(url.host_str(), Some("threads.com"));
    let params: HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(params["scope"], "threads_basic");
    assert_eq!(
        params["redirect_uri"],
        resumed["callbackUrl"].as_str().unwrap()
    );
    let (status, cleared) = request(
        app,
        "PUT",
        path,
        cookie,
        ORIGIN,
        json!({
            "enabled":true,"appId":"123","expectedRevision":resumed["revision"],"disconnect":true
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["enabled"], false);
    assert_eq!(cleared["hasAppSecret"], true);
    assert!(cleared["username"].is_null() && cleared["expiresAtMs"].is_null());
}

async fn assert_social_delivery(app: &Router, cookie: Option<&str>) {
    let directory = || async {
        let (code, directory) = request(
            app,
            "GET",
            "/api/account/chat/connections",
            cookie,
            ORIGIN,
            Value::Null,
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        directory["connections"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["provider"] == "zernio")
            .unwrap()
            .clone()
    };
    let wa = directory().await;
    let body = json!({"connectionId":wa["connectionId"], "authGeneration":wa["authGeneration"],
        "configurationRevision":wa["configurationRevision"],"externalThreadKey":"wa-receipts"});
    let participant = "/api/account/chat/connections/participant";
    let resolve = "/api/account/crm/identities/resolve";
    let batch = json!({"identities":[{"channel":"instagram","externalValue":"unknown",
        "identityScope":"zernio:fixture", "integrationAccountId":"fixture"}]});
    for (path, input) in [(participant, body.clone()), (resolve, batch.clone())] {
        let (code, _) = request(app, "POST", path, None, ORIGIN, input).await;
        assert_eq!(code, StatusCode::UNAUTHORIZED);
    }
    let (code, empty) = request(app, "POST", resolve, cookie, ORIGIN, batch).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(empty, json!({"matches":[]}));
    let (code, _) = request(app, "POST", participant, cookie, ORIGIN, body.clone()).await;
    assert_eq!(code, StatusCode::BAD_REQUEST);
    let mut stale = body.clone();
    stale["authGeneration"] = json!(uuid::Uuid::new_v4());
    assert_eq!(
        request(app, "POST", participant, cookie, ORIGIN, stale)
            .await
            .0,
        StatusCode::CONFLICT
    );

    let mut revision = wa["changeRevision"].as_i64().unwrap();
    let mut file_id = None::<String>;
    for (event, kind, changed, status) in [
        ("ev-read", "message.read", true, "read"),
        ("ev-read", "message.read", false, "read"),
        ("ev-late", "message.sent", true, "read"),
        ("ev-repeat", "message.sent", false, "read"),
        ("ev-delete", "message.deleted", true, "deleted"),
    ] {
        let payload = json!({"id":event, "apiVersion":2, "type":kind,
            "data":{"object":{"id":"wa-new","direction":"outgoing","accountId":"wa-1",
              "platform":"whatsapp","conversationId":"wa-receipts"}}});
        assert_eq!(
            deliver_social(app, event, payload, 0, false).await,
            StatusCode::NO_CONTENT
        );
        if changed {
            revision += 1;
        }
        assert_eq!(directory().await["changeRevision"], revision);
        let (code, page) = request(
            app,
            "POST",
            "/api/account/chat/connections/messages",
            cookie,
            ORIGIN,
            body.clone(),
        )
        .await;
        assert_eq!(code, StatusCode::OK);
        let message = &page["items"][0];
        assert_eq!(message["externalMessageId"], "wa-new");
        assert!(!page.to_string().contains("cdn.whatsapp.net"));
        if status != "deleted" {
            let file = &message["attachments"][0];
            let id = file["id"].as_str().unwrap();
            assert_eq!(file["mediaType"], "image/jpeg");
            assert!(!id.is_empty());
            assert_eq!(file_id.get_or_insert_with(|| id.to_owned()), id);
        } else {
            assert_eq!(message["attachments"], json!([]));
            let path = format!(
                "/api/account/chat/attachments/download?connectionId={}&authGeneration={}&configurationRevision={}&id={}",
                wa["connectionId"].as_str().unwrap(),
                wa["authGeneration"].as_str().unwrap(),
                wa["configurationRevision"].as_str().unwrap(),
                file_id.as_deref().unwrap()
            );
            assert_eq!(
                binary(app, &path, cookie, None, None).await.0,
                StatusCode::NOT_FOUND
            );
        }
        if status == "deleted" {
            assert_eq!(message["deleted"], true);
            assert_eq!(message["text"], "");
        } else {
            assert_eq!(message["deliveryStatus"], status);
            assert_eq!(message["echo"], matches!(event, "ev-late" | "ev-repeat"));
        }
    }
    let mut wa = body.clone();
    wa["externalThreadKey"] = json!("wa-interactions");
    let messages = "/api/account/chat/connections/messages";
    let payload = json!({"id":"tap","apiVersion":2,"type":"message.received","data":{
        "metadata":{"quickReply":{"payload":"selection"},"replyTo":"wamid.parent"},
        "object":{"id":"wa-new","accountId":"wa-1","platform":"whatsapp","conversationId":"wa-interactions",
        "sentAt":chrono::Utc::now().to_rfc3339(),"direction":"incoming"}}});
    for _ in 0..2 {
        assert_eq!(
            deliver_social(app, "tap", payload.clone(), 0, false).await,
            StatusCode::NO_CONTENT
        );
    }
    let (_, with_tap) = request(app, "POST", messages, cookie, ORIGIN, wa.clone()).await;
    let tap = with_tap["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["externalMessageId"] == "wa-new")
        .unwrap();
    assert_eq!(
        tap["interaction"],
        json!({"quickReplyPayload":"selection","replyToExternalMessageId":"wamid.parent"})
    );
    let mut mark = body;
    mark["seenMessageId"] = json!(uuid::Uuid::new_v4());
    let (code, _) = request(
        app,
        "POST",
        "/api/account/chat/connections/mark-read",
        cookie,
        ORIGIN,
        mark,
    )
    .await;
    assert_eq!(code, StatusCode::CONFLICT);
}

async fn assert_legacy_replay(app: &Router, cookie: Option<&str>, key: &str) {
    let (_, directory) = request(
        app,
        "GET",
        "/api/account/chat/connections",
        cookie,
        ORIGIN,
        Value::Null,
    )
    .await;
    let wa = directory["connections"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["provider"] == "zernio")
        .unwrap();
    let body = json!({"connectionId":wa["connectionId"], "authGeneration":wa["authGeneration"],
        "configurationRevision":wa["configurationRevision"],"externalThreadKey":"wa-thread",
        "text":"private fixture reply", "idempotencyKey":key});
    let (status, result) = request(
        app,
        "POST",
        "/api/account/chat/connections/send",
        cookie,
        ORIGIN,
        body.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["externalMessageId"], "wa-reply-fixture");
    let mut conflict = body;
    conflict["text"] = json!("changed payload");
    assert_eq!(
        request(
            app,
            "POST",
            "/api/account/chat/connections/send",
            cookie,
            ORIGIN,
            conflict
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
}

async fn visitor_messages(app: &Router, token: &str, body: Option<Value>) -> Value {
    let request = Request::builder()
        .method(if body.is_some() { "POST" } else { "GET" })
        .uri("/api/public/website-chat/messages")
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header("x-visitor-token", token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(
            body.map(|value| Body::from(value.to_string()))
                .unwrap_or_default(),
        )
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    serde_json::from_slice(&to_bytes(response.into_body(), 16384).await.unwrap()).unwrap()
}

async fn binary(
    app: &Router,
    path: &str,
    cookie: Option<&str>,
    token: Option<&str>,
    data: Option<&'static str>,
) -> (StatusCode, bytes::Bytes) {
    let mut b = Request::builder()
        .method(if data.is_some() { "POST" } else { "GET" })
        .uri(path)
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header(header::CONTENT_TYPE, "application/octet-stream");
    if let Some(cookie) = cookie {
        b = b.header(header::COOKIE, cookie);
    }
    if let Some(token) = token {
        b = b.header("x-visitor-token", token);
    }
    let response = app
        .clone()
        .oneshot(b.body(Body::from(data.unwrap_or_default())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    if data.is_none() && status == StatusCode::OK {
        assert_eq!(response.headers()["x-chat-media-type"], "text/plain");
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "application/octet-stream"
        );
    }
    (status, to_bytes(response.into_body(), 16384).await.unwrap())
}

async fn assert_chat_media(
    app: &Router,
    cookie: Option<&str>,
    token: &str,
    site: Value,
    wa: Value,
) {
    let guest = "/api/public/website-chat/attachments";
    let account = "/api/account/chat/attachments";
    let send = "/api/account/chat/connections/send";
    let query = |t: &Value| {
        format!(
            "connectionId={}&authGeneration={}&configurationRevision={}",
            t["connectionId"].as_str().unwrap(),
            t["authGeneration"].as_str().unwrap(),
            t["configurationRevision"].as_str().unwrap()
        )
    };
    let (status, _) = binary(
        app,
        &format!("{guest}?filename=fake.png"),
        None,
        Some(token),
        Some("not a raster"),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, raw) = binary(
        app,
        &format!("{guest}?filename=visitor.txt"),
        None,
        Some(token),
        Some("hello visitor"),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{raw:?}");
    let file: Value = serde_json::from_slice(&raw).unwrap();
    let id = file["id"].as_str().unwrap();
    let read_guest = format!("{guest}?id={id}");
    assert_eq!(
        binary(app, &read_guest, None, Some(token), None).await.0,
        StatusCode::NOT_FOUND
    );
    let body = json!({"idempotencyKey":uuid::Uuid::new_v4(),"text":"","attachmentId":id});
    let msg = visitor_messages(app, token, Some(body.clone())).await;
    assert_eq!(msg["attachments"][0], file);
    assert_eq!(visitor_messages(app, token, Some(body)).await, msg);
    let (_, second) = request(
        app,
        "POST",
        "/api/public/website-chat/session",
        None,
        ORIGIN,
        json!({"visitorName":"Other"}),
    )
    .await;
    assert_eq!(
        binary(
            app,
            &read_guest,
            None,
            Some(second["visitorToken"].as_str().unwrap()),
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let read = format!("{account}/download?{}&id={id}", query(&site));
    assert_eq!(
        binary(app, &read, cookie, None, None).await.1,
        "hello visitor"
    );
    assert_eq!(
        binary(
            app,
            &format!("{account}/download?{}&id={id}", query(&wa)),
            cookie,
            None,
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let mut wa = wa;
    wa["externalThreadKey"] = json!("wa-thread");
    for (native, mut target) in [(true, site), (false, wa)] {
        let upload = format!(
            "{account}/upload?{}&externalThreadKey={}&filename=staff.txt",
            query(&target),
            target["externalThreadKey"].as_str().unwrap()
        );
        let (status, raw) = binary(app, &upload, cookie, None, Some("staff file")).await;
        assert_eq!(status, StatusCode::CREATED, "{raw:?}");
        let attachment: Value = serde_json::from_slice(&raw).unwrap();
        assert!(!raw.windows(5).any(|w| w == b"https"));
        target["text"] = json!("");
        target["idempotencyKey"] = json!(uuid::Uuid::new_v4());
        target["attachmentId"] = attachment["id"].clone();
        for _ in 0..2 {
            let (status, receipt) =
                request(app, "POST", send, cookie, ORIGIN, target.clone()).await;
            assert_eq!(status, StatusCode::OK, "{receipt}");
            assert!(!receipt.to_string().contains("X-Amz-"));
        }
        let id = attachment["id"].as_str().unwrap();
        if native {
            let history = visitor_messages(app, token, None).await;
            assert!(
                history["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m["attachments"][0] == attachment)
            );
            assert_eq!(
                binary(app, &format!("{guest}?id={id}"), None, Some(token), None)
                    .await
                    .1,
                "staff file"
            );
        }
        target["idempotencyKey"] = json!(uuid::Uuid::new_v4());
        assert!(
            !request(app, "POST", send, cookie, ORIGIN, target)
                .await
                .0
                .is_success()
        );
    }
}

async fn guest_action(app: &Router, token: &str, action: &str, body: Value) -> StatusCode {
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/public/website-chat/{action}"))
        .header(header::HOST, HOST)
        .header(header::ORIGIN, ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header("x-visitor-token", token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    app.clone().oneshot(req).await.unwrap().status()
}

async fn assert_chat_interactions(
    app: &Router,
    cookie: Option<&str>,
    token: &str,
    mut staff: Value,
    visitor: &Value,
    mut wa: Value,
) {
    let send = "/api/account/chat/connections/send";
    let messages = "/api/account/chat/connections/messages";
    let mark = "/api/account/chat/connections/mark-read";
    let choices = json!([{"title":"同意","payload":"yes"},{"title":"拒绝","payload":"no"}]);
    staff["interaction"] = json!({"replyToExternalMessageId":visitor["id"],"quickReplies":choices});
    staff["text"] = json!("确认吗");
    staff["idempotencyKey"] = json!(uuid::Uuid::new_v4());
    let (code, receipt) = request(app, "POST", send, cookie, ORIGIN, staff.clone()).await;
    assert_eq!(code, StatusCode::OK, "{receipt:?}");
    let id = &receipt["externalMessageId"];
    let public = visitor_messages(app, token, None).await;
    let offered = public["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == *id)
        .unwrap();
    assert_eq!(offered["interaction"], staff["interaction"]);
    assert_ne!(offered["deliveryStatus"], "read");
    staff["interaction"]["quickReplies"][0]["payload"] = json!("changed");
    assert_eq!(
        request(app, "POST", send, cookie, ORIGIN, staff).await.0,
        StatusCode::CONFLICT
    );
    for _ in 0..2 {
        assert_eq!(
            guest_action(app, token, "mark-read", json!({"seenMessageId":id})).await,
            StatusCode::NO_CONTENT
        );
    }
    let history = visitor_messages(app, token, None).await;
    assert!(
        history["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == *id && m["deliveryStatus"] == "read")
    );
    let mut selection = json!({"idempotencyKey":uuid::Uuid::new_v4(),"text":"同意",
        "interaction":{"replyToExternalMessageId":id,"quickReplyPayload":"no"}});
    assert_eq!(
        guest_action(app, token, "messages", selection.clone()).await,
        StatusCode::CONFLICT
    );
    selection["interaction"]["quickReplyPayload"] = json!("yes");
    let chosen = visitor_messages(app, token, Some(selection.clone())).await;
    assert_eq!(chosen["interaction"], selection["interaction"]);
    assert_eq!(chosen, visitor_messages(app, token, Some(selection)).await);

    wa["externalThreadKey"] = json!("wa-interactions");
    let (code, page) = request(app, "POST", messages, cookie, ORIGIN, wa.clone()).await;
    assert_eq!(code, StatusCode::OK, "{page:?}");
    assert_eq!(page["replyWindow"]["state"], "open");
    assert_eq!(page["items"][0]["canQuote"], true);
    let cursor = request(
        app,
        "POST",
        "/api/account/chat/connections/changes",
        cookie,
        ORIGIN,
        json!({}),
    )
    .await
    .1;
    let mut seen = wa.clone();
    seen["seenMessageId"] = json!("wa-new");
    let (code, ack) = request(app, "POST", mark, cookie, ORIGIN, seen).await;
    assert_eq!(code, StatusCode::OK, "{ack:?}");
    assert_eq!(ack["receiptSent"], true);
    assert_ne!(
        request(
            app,
            "POST",
            "/api/account/chat/connections/changes",
            cookie,
            ORIGIN,
            json!({})
        )
        .await
        .1,
        cursor
    );
    let mut msg = wa.clone();
    msg["idempotencyKey"] = json!(uuid::Uuid::new_v4());
    msg["text"] = json!("确认吗");
    msg["interaction"] = json!({"replyToExternalMessageId":"wa-new","quickReplies":choices});
    let (code, accepted) = request(app, "POST", send, cookie, ORIGIN, msg.clone()).await;
    assert_eq!(code, StatusCode::OK, "{accepted:?}");
    assert_eq!(accepted["externalMessageId"], "wamid.reply");
    let (_, page) = request(app, "POST", messages, cookie, ORIGIN, wa.clone()).await;
    assert!(
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["externalMessageId"] == "wamid.reply"
                && m["interaction"] == msg["interaction"])
    );
    msg["interaction"]["quickReplies"][0]["title"] = json!("其他");
    assert_eq!(
        request(app, "POST", send, cookie, ORIGIN, msg.clone())
            .await
            .0,
        StatusCode::CONFLICT
    );
    msg["idempotencyKey"] = json!(uuid::Uuid::new_v4());
    msg["externalThreadKey"] = json!("wa-never-observed");
    let (code, rejected) = request(app, "POST", send, cookie, ORIGIN, msg).await;
    assert_eq!(code, StatusCode::CONFLICT);
    assert_eq!(rejected["error"], "chat_quote_unavailable");
    wa["externalThreadKey"] = json!("wa-closed");
    // First request reached the provider with an unknown result. Learning
    // that the window closed must not turn it into a definite refusal.
    let mut uncertain = wa.clone();
    uncertain["text"] = json!("ambiguous");
    uncertain["idempotencyKey"] = json!(uuid::Uuid::new_v4());
    assert_eq!(
        request(app, "POST", send, cookie, ORIGIN, uncertain.clone())
            .await
            .1["error"],
        "inbox_reply_unconfirmed"
    );
    let (_, page) = request(app, "POST", messages, cookie, ORIGIN, wa.clone()).await;
    assert_eq!(page["replyWindow"]["state"], "closed");
    assert_eq!(
        request(app, "POST", send, cookie, ORIGIN, uncertain)
            .await
            .1["error"],
        "inbox_reply_unconfirmed"
    );
    wa["text"] = json!("do not send");
    wa["idempotencyKey"] = json!(uuid::Uuid::new_v4());
    let (code, error) = request(app, "POST", send, cookie, ORIGIN, wa).await;
    assert_eq!(code, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(error["error"], "inbox_reply_window_closed");
}

async fn assert_chat_sync(app: &Router, cookie: Option<&str>, directory: &Value) -> String {
    let rows = directory["connections"].as_array().unwrap();
    let target = |provider: &str| {
        let row = rows.iter().find(|c| c["provider"] == provider).unwrap();
        json!({"connectionId":row["connectionId"],"authGeneration":row["authGeneration"],
            "configurationRevision":row["configurationRevision"]})
    };
    let list = "/api/account/chat/connections/conversations";
    let changes = "/api/account/chat/connections/changes";
    let mut wa = target("zernio");
    wa["limit"] = json!(50);
    let (code, page) = request(app, "POST", list, cookie, ORIGIN, wa).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(page["items"][0]["unreadCount"], 5);
    assert_eq!(page["items"][0]["participantId"], "fixture-peer");
    assert_eq!(page["items"][0]["unreadCountKnown"], true);
    assert_eq!(page["items"][0]["starred"], false);
    let star = "/api/account/chat/connections/star";
    let mut flag = target("zernio");
    flag["externalThreadKey"] = page["items"][0]["externalThreadKey"].clone();
    flag["starred"] = json!(true);
    assert!(
        !request(app, "POST", star, None, ORIGIN, flag.clone())
            .await
            .0
            .is_success()
    );
    for (key, value) in [
        ("authGeneration", json!(uuid::Uuid::new_v4())),
        ("configurationRevision", json!(uuid::Uuid::new_v4())),
        ("externalThreadKey", json!("wrong-scope-thread")),
        ("externalThreadKey", json!("")),
    ] {
        let mut invalid = flag.clone();
        invalid[key] = value;
        assert!(
            !request(app, "POST", star, cookie, ORIGIN, invalid)
                .await
                .0
                .is_success()
        );
    }
    for enabled in [true, true, false] {
        flag["starred"] = json!(enabled);
        let (code, saved) = request(app, "POST", star, cookie, ORIGIN, flag.clone()).await;
        assert_eq!(code, StatusCode::OK, "{saved}");
        assert_eq!(saved["starred"], enabled);
        let (_, page) = request(app, "POST", list, cookie, ORIGIN, target("zernio")).await;
        assert_eq!(page["items"][0]["starred"], enabled);
        assert_eq!(page["items"][1]["starred"], false);
        assert_eq!(page["items"][0]["unreadCount"], 5);
    }

    let (code, session) = request(
        app,
        "POST",
        "/api/public/website-chat/session",
        None,
        ORIGIN,
        json!({"visitorName":"Fixture"}),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    let token = session["visitorToken"].as_str().unwrap();
    let post = json!({"text":"访客消息","idempotencyKey":uuid::Uuid::new_v4()});
    let (_, cursor) = request(app, "POST", changes, cookie, ORIGIN, json!({})).await;
    assert!(cursor["cursor"].is_string());
    assert!(
        !request(app, "POST", changes, None, ORIGIN, json!({}))
            .await
            .0
            .is_success()
    );
    let stream = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/account/mail-push/foreground")
                .header(header::HOST, HOST)
                .header(header::ORIGIN, ORIGIN)
                .header(
                    header::COOKIE,
                    format!(
                        "{}; getrich_push_device={}",
                        cookie.unwrap(),
                        uuid::Uuid::new_v4()
                    ),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(stream.status(), StatusCode::OK);
    let mut events = stream.into_body().into_data_stream();
    let (wake, sent) = tokio::time::timeout(std::time::Duration::from_secs(4), async {
        tokio::join!(
            request(app, "POST", changes, cookie, ORIGIN, cursor.clone()),
            visitor_messages(app, token, Some(post.clone()))
        )
    })
    .await
    .expect("committed visitor message did not wake a second client");
    assert_eq!(wake.0, StatusCode::OK);
    assert_ne!(wake.1, cursor);
    use futures::StreamExt;
    tokio::time::timeout(std::time::Duration::from_secs(4), async {
        while let Some(frame) = events.next().await {
            let frame = frame.unwrap();
            let text = std::str::from_utf8(&frame).unwrap();
            if text.contains("chat.changed") {
                assert!(text.contains("invalidate"));
                assert!(!text.contains("访客消息"));
                return;
            }
        }
        panic!("foreground stream disconnected");
    })
    .await
    .expect("missing chat refresh on the shared SSE stream");
    drop(events);
    assert_eq!(sent, visitor_messages(app, token, Some(post)).await);
    assert_eq!(
        request(app, "POST", changes, cookie, ORIGIN, json!({}))
            .await
            .1,
        wake.1
    );
    let site = target("native_website");
    let (_, page) = request(app, "POST", list, cookie, ORIGIN, site.clone()).await;
    let row = &page["items"][0];
    assert_eq!(row["unreadCount"], 1);
    let mut mark = site.clone();
    mark["externalThreadKey"] = row["externalThreadKey"].clone();
    mark["seenMessageId"] = sent["id"].clone();
    let (code, result) = request(
        app,
        "POST",
        "/api/account/chat/connections/mark-read",
        cookie,
        ORIGIN,
        mark,
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(result["unreadCount"], 0);
    let mut tracked = site.clone();
    let id = row["conversationId"].as_str().unwrap();
    tracked["trackedUnread"] = json!([id, uuid::Uuid::new_v4()]);
    let (code, snapshot) = request(app, "POST", list, cookie, ORIGIN, tracked).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(snapshot["unreadCounts"], json!({(id): 0}));
    let new_cursor = request(app, "POST", changes, cookie, ORIGIN, json!({}))
        .await
        .1;
    assert_ne!(new_cursor, wake.1);
    let mut send = site;
    send["externalThreadKey"] = row["externalThreadKey"].clone();
    send["text"] = json!("客服回复");
    send["idempotencyKey"] = json!(uuid::Uuid::new_v4());
    for _ in 0..2 {
        assert_eq!(
            request(
                app,
                "POST",
                "/api/account/chat/connections/send",
                cookie,
                ORIGIN,
                send.clone()
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    assert_ne!(
        new_cursor,
        request(app, "POST", changes, cookie, ORIGIN, json!({}))
            .await
            .1
    );
    let public = visitor_messages(app, token, None).await;
    assert_eq!(public["messages"].as_array().unwrap().len(), 2);
    assert!(
        public["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["text"] == "客服回复")
    );
    Box::pin(assert_chat_media(
        app,
        cookie,
        token,
        send.clone(),
        target("zernio"),
    ))
    .await;
    Box::pin(assert_chat_interactions(
        app,
        cookie,
        token,
        send,
        &sent,
        target("zernio"),
    ))
    .await;
    token.to_owned()
}

async fn legacy_attachments(
    pool: &sqlx::PgPool,
    stored: &Mutex<HashMap<String, bytes::Bytes>>,
) -> uuid::Uuid {
    // Model the rows left by an upgrade: a bound visitor file and an
    // expired, retired social object. No new PUT may use the old layout.
    let (id, key) = sqlx::query_as::<_, (uuid::Uuid, String)>(
        "UPDATE facai.chat_attachments SET object_key =
           concat('chat/v1/',workspace_id,'/',connection_id,'/',auth_generation,'/',id,'.txt')
         WHERE visitor_hash IS NOT NULL AND message_id IS NOT NULL RETURNING id,object_key",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let retired = sqlx::query_scalar::<_, String>(
        "INSERT INTO facai.chat_attachments(workspace_id,connection_id,auth_generation,id,
              thread_key,filename,media_type,object_key,expires_at,retiring)
         SELECT workspace_id,connection_id,auth_generation,$1,thread_key,filename,media_type,
                concat('chat/v1/',workspace_id,'/',connection_id,'/',auth_generation,'/',$1::uuid,'.media'),now(),true
         FROM facai.chat_attachments WHERE send_request IS NOT NULL RETURNING object_key",
    )
    .bind(uuid::Uuid::new_v4())
    .fetch_one(pool)
    .await
    .unwrap();
    let mut objects = stored.lock().await;
    let body = objects
        .remove(&format!("chat/website/attachments/{}.txt", id.simple()))
        .unwrap();
    objects.insert(key, body);
    objects.insert(retired, bytes::Bytes::from_static(b"old media"));
    id
}

#[test]
#[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
fn zernio_and_provider_credentials_are_verified_encrypted_and_admin_only() {
    // The combined in-process HTTP fixture drives multiple routers on the
    // test thread. Keep its large debug futures off the default libtest stack.
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(run_provider_fixture())
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn run_provider_fixture() {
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

    let objects = Arc::new(Mutex::new(HashMap::<String, bytes::Bytes>::new()));
    let stored = objects.clone();
    let fixture = Router::new()
        .route("/fixture-bucket/{*key}",axum::routing::any(move |method:axum::http::Method,headers:HeaderMap,Path(key):Path<String>,body:bytes::Bytes|{
            let objects=objects.clone();
            async move{
                let parts:Vec<_>=key.split('/').collect();
                assert_eq!(parts[0],"chat");
                if parts[1]=="v1" {
                    assert_eq!(parts.len(),6);
                    assert!(matches!(method, axum::http::Method::GET | axum::http::Method::DELETE));
                } else {
                    assert_eq!(parts.len(),4);
                    assert!(matches!(parts[1],"website"|"whatsapp"|"instagram"|"facebook"));
                    assert!(matches!(parts[2],"attachments"|"media"|"avatars"));
                }
                assert!(headers[header::AUTHORIZATION].to_str().unwrap().starts_with("AWS4-HMAC-SHA256 "));
                let mut objects=objects.lock().await;
                match method {
                    axum::http::Method::PUT=>{objects.insert(key,body);(StatusCode::OK,bytes::Bytes::new())},
                    axum::http::Method::GET=>match objects.get(&key){
                        Some(body)=>(StatusCode::OK,body.clone()),None=>(StatusCode::NOT_FOUND,bytes::Bytes::new())
                    },
                    axum::http::Method::DELETE=>{objects.remove(&key);(StatusCode::OK,bytes::Bytes::new())},
                    _=>panic!("unexpected R2 method")
                }
            }
        }))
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
                            {"id":"wa-1","platform":"whatsapp","status":"connected",
                              "username":"+1 202 555 0146","displayName":"Sales"},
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
                      "lastMessage":"Real fixture preview","unreadCount":5,"participantId":"fixture-peer"})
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
                    if body["conversationId"] == "wa-closed" && body["message"] == "ambiguous" {
                        return (StatusCode::BAD_GATEWAY, Json(json!({})));
                    }
                    if body["conversationId"] == "wa-interactions" {
                        assert_eq!(body["replyTo"],"wa-new");
                        assert_eq!(body["quickReplies"],json!([{"title":"同意","payload":"yes"},{"title":"拒绝","payload":"no"}]));
                        return (StatusCode::OK,Json(json!({"conversationId":"wa-interactions","messageId":"wamid.reply"})));
                    }
                    assert_eq!(body["conversationId"], "wa-thread");
                    let idempotency = headers["idempotency-key"].to_str().unwrap().to_owned();
                    assert_eq!(idempotency.len(), 64);
                    if body["message"] == "window closed" {
                        return (StatusCode::BAD_REQUEST, Json(json!({"error":{"code":"template_required"}})));
                    }
                    if let Some(url)=body["attachmentUrl"].as_str() {
                        assert_eq!(body["attachmentType"],"file");
                        assert!(body.get("message").is_none());
                        assert!(url.contains("/fixture-bucket/chat/whatsapp/attachments/") && url.contains("X-Amz-Expires=600") && url.contains("X-Amz-Signature="));
                        return (StatusCode::OK,Json(json!({"conversationId":"wa-thread","messageId":"wa-media"})));
                    }
                    assert_eq!(body["message"], "private fixture reply");
                    let id = recorded.lock().await.entry(idempotency).or_insert("wa-reply-fixture".to_owned()).clone();
                    (StatusCode::OK, Json(json!({"conversationId":"wa-thread","messageId":id})))
                }
            }),
        )
        .route(
            "/v2/conversations/{id}/reads",
            post(|headers: HeaderMap, Path(id): Path<String>, Query(query): Query<HashMap<String,String>>| async move {
                assert!(bearer(&headers, ZERNIO_KEY));
                assert_eq!(id,"wa-interactions");
                assert_eq!(query["accountId"],"wa-1");
                assert_eq!(query["sendReceipt"],"true");
                Json(json!({"conversationId":id,"markedCount":1,"receiptSent":true}))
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
                let mut data = json!([{
                    "id": if older { "wa-old" } else { "wa-new" },
                    "accountId": if deliberately_wrong { "unbound" } else { "wa-1" },
                    "conversationId":id,"platform":"whatsapp","direction":if id == "wa-receipts" {"outgoing"} else {"incoming"},
                    "deliveryStatus":"sent",
                    "attachments":if id=="wa-receipts"{json!([{"type":"image","url":"https://cdn.whatsapp.net/p?fixture=secret"}])}else{json!([])},
                    "message": if older { "Older fixture message" } else { "Actual fixture text" },
                    "createdAt":if id=="wa-interactions" || id=="wa-thread" {
                        chrono::Utc::now().to_rfc3339()
                    } else if id=="wa-closed" { (chrono::Utc::now()-chrono::Duration::hours(25)).to_rfc3339() } else { "2026-12-15T19:59:00Z".to_owned() }
                }]);
                if id=="wa-interactions" {
                    assert_eq!(query["include"],"metadata");
                    data.as_array_mut().unwrap().push(json!({"id":"wamid.reply","accountId":"wa-1",
                        "conversationId":id,"platform":"whatsapp","direction":"outgoing","deliveryStatus":"sent",
                        "message":"确认吗","createdAt":chrono::Utc::now().to_rfc3339()}));
                }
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
    admin.chat_media = Some(getrich_server::chat::media::MediaStore::new(
        getrich_server::r2_storage::SharedR2Config {
            endpoint: mock.clone(),
            bucket: "fixture-bucket".into(),
            region: "auto".into(),
            access_key_id: "fixture".into(),
            secret_access_key: "fixture".into(),
            request_timeout: std::time::Duration::from_secs(3),
        },
    ));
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
        crm_store: Some(getrich_db::crm::CrmStore::new(pool.clone())),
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
        initial_gmail["requiredScopes"],
        json!(getrich_integrations::gmail::types::GMAIL_REQUIRED_SCOPES)
    );
    assert_eq!(
        initial_gmail["optionalScopes"],
        json!(getrich_integrations::gmail::types::GMAIL_AVATAR_SCOPES)
    );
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
    assert_eq!(
        saved_gmail["optionalScopes"],
        initial_gmail["optionalScopes"]
    );
    let (changed_id, _) = request(
        &app,
        "PUT",
        GMAIL_CONFIG,
        cookie,
        ORIGIN,
        json!({"revision":saved_gmail["revision"],"clientId":"other.apps.googleusercontent.com"}),
    )
    .await;
    assert_eq!(changed_id, StatusCode::BAD_REQUEST);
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
    assert_eq!(config_res["accounts"][0]["label"], "+1 202 555 0146");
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
    let visitor_token = Box::pin(assert_chat_sync(&app, cookie, &directory)).await;
    // An accepted social send survives normal cleanup. Simulate retirement.
    assert_eq!(stored.lock().await.len(), 3);
    let legacy_id = legacy_attachments(&pool, &stored).await;
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT expires_at='infinity' FROM facai.chat_attachments
        WHERE send_request IS NOT NULL"
        )
        .fetch_one(&pool)
        .await
        .unwrap()
    );
    assert_eq!(sqlx::query("UPDATE facai.chat_attachments SET expires_at=now()-interval '1 minute' WHERE send_request IS NOT NULL")
        .execute(&pool).await.unwrap().rows_affected(),1);
    getrich_server::chat::media::cleanup(&state).await.unwrap();
    assert_eq!(stored.lock().await.len(), 2);
    let legacy_path = format!("/api/public/website-chat/attachments?id={legacy_id}");
    assert_eq!(
        binary(&app, &legacy_path, None, Some(&visitor_token), None)
            .await
            .1,
        "hello visitor"
    );
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT count(*) FROM facai.chat_attachments WHERE message_id IS NOT NULL AND expires_at IS NULL").fetch_one(&pool).await.unwrap(),2);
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
    Box::pin(assert_social_delivery(&app, cookie)).await;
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
    Box::pin(assert_legacy_replay(&app, cookie, &send_key)).await;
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
    let current_media_scope = || {
        sqlx::query_scalar::<_, uuid::Uuid>(
            "SELECT media_scope FROM facai.chat_connections
      WHERE provider='zernio' AND provider_account_id='wa-1'",
        )
        .fetch_one(&pool)
    };
    let wa_media = current_media_scope().await.unwrap();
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
    assert_eq!(current_media_scope().await.unwrap(), wa_media);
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
    let now = chrono::Utc::now();
    verification_settings.write(Provider::MetaThreads, None, &json!({
        "enabled":true, "app_id":"123","app_secret":"private-fixture-secret","needs_reauthorization":false,
        "grant":{"access_token":"private-fixture-token","user_id":"456","username":"threads_fixture",
        "issued_at":now,"checked_at":now,"expires_at":now+chrono::TimeDelta::days(59)}
    })).await.unwrap().unwrap();
    verify_threads_switch(&app, cookie).await;
    verify_cloud_switch(&app, cookie, &verification_settings, &state).await;
    let secret = "fixture-meta-webhook";
    let meta = SavedMetaFacebookSettings {
        enabled: true,
        app_id: Some("123".into()),
        verify_token: Some("verify-fixture".into()),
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
    let payload = json!({"object":"page","entry":[{"id":"100","messaging":[{"sender":{"id":"200"},"recipient":{"id":"100"},"message":{"mid":"fixture-meta-1","text":"hello","attachments":[{"type":"image","payload":{"url":"https://scontent.fbcdn.net/image?id=private"}}]}}]}]}).to_string();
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
    verify_meta_switch(&app, cookie, "facebook", async {
        deliver_meta().await.unwrap().status()
    })
    .await;
    assert_eq!(
        conn_store
            .get_by_id(workspace, conn.connection_id)
            .await
            .unwrap()
            .unwrap()
            .connection_state,
        ConnectionState::PendingVerification
    );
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
    let sources:Vec<String>=sqlx::query_scalar("SELECT sealed_source FROM facai.chat_attachments WHERE thread_key='200' AND sealed_source IS NOT NULL")
        .fetch_all(&pool).await.unwrap();
    assert!(!sources.is_empty() && sources.iter().all(|s| !s.contains("fbcdn.net")));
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
    let legacy_revision = verification_settings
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
    let deliver_ig_entries = |entries: Value| {
        let payload = json!({"object":"instagram","entry":entries}).to_string();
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
    let deliver_ig_item =
        |item: Value| deliver_ig_entries(json!([{"id":"300","messaging":[item]}]));
    let deliver_ig = |mid: &str| {
        deliver_ig_item(
            json!({"sender":{"id":"400"},"recipient":{"id":"300"},"message":{"mid":mid,"text":"hello"}}),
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
    // Authorization failures are scoped to a single BISU, even when two
    // businesses use the same app. No requests leave this local fixture.
    let mut unified = ig;
    unified.app_id = Some("123".into());
    unified.verify_token = Some("verify-fixture".into());
    unified.confirm_non_expiring = true;
    unified.config_id = Some("777".into());
    for (business, accounts) in [("1", vec!["300", "301"]), ("2", vec!["302", "303"])] {
        unified.bind_grant(
            business.into(),
            getrich_server::integration_settings::InstagramBusinessGrant {
                access_token: format!("fixture-{business}"),
                account_ids: accounts.into_iter().map(str::to_owned).collect(),
                granted_scopes: vec!["instagram_basic".into(), "instagram_manage_messages".into()],
                expires_at_ms: None,
                non_expiring: true,
            },
        );
    }
    let revision = verification_settings
        .write(Provider::MetaInstagram, Some(legacy_revision), &unified)
        .await
        .unwrap()
        .unwrap();
    let mut bindings = Vec::new();
    for id in ["300", "301", "302"] {
        bindings.push(
            conn_store
                .upsert(&UpsertChatConnection {
                    workspace_id: workspace,
                    account_subject: None,
                    channel: ChatChannel::Instagram,
                    provider: ChatProviderKind::Meta,
                    provider_integration_ref: "meta-instagram",
                    provider_account_id: id,
                    native_account_ref: Some(id),
                    display_name: "fixture",
                    avatar_url: None,
                    enabled: true,
                    authorization_state: AuthorizationState::Authorized,
                    connection_state: ConnectionState::PendingVerification,
                })
                .await
                .unwrap(),
        );
    }
    let resumed_revision = verify_meta_switch(&app, cookie, "instagram", async {
        deliver_ig("paused-ig").await.unwrap().status()
    })
    .await;
    assert_ne!(resumed_revision, revision);
    for binding in &mut bindings {
        let resumed = conn_store
            .get_by_id(workspace, binding.connection_id)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(resumed.auth_generation, binding.auth_generation);
        assert_eq!(
            resumed.connection_state,
            ConnectionState::PendingVerification
        );
        *binding = resumed;
    }
    Box::pin(chat_avatar::verify(&state, &pool, &stored)).await;
    verify_instagram_repair(&state, &pool, &bindings[0]).await;
    Box::pin(verify_social_storage(
        &app,
        cookie,
        &pool,
        &bindings[0],
        &state,
        resumed_revision,
    ))
    .await;
    Box::pin(verify_media_reconnect(
        &app,
        cookie,
        &state,
        &pool,
        &mut bindings,
        resumed_revision,
    ))
    .await;
    // A late signed delivery is still the first real webhook. Its duplicate
    // cannot create another message or notification after a repair.
    let late = json!({"sender":{"id":"403"},"recipient":{"id":"300"},
        "timestamp":chrono::Utc::now().timestamp_millis(),
        "message":{"mid":"gap-in","text":"missed incoming"}});
    for _ in 0..2 {
        assert_eq!(
            deliver_ig_item(late.clone()).await.unwrap().status(),
            StatusCode::OK
        );
    }
    let repaired = conn_store
        .get_by_id(workspace, bindings[0].connection_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(repaired.connection_state, ConnectionState::Connected);
    assert_eq!(
        getrich_db::chat::instagram::history(
            &pool,
            state.crypto.as_ref().unwrap(),
            &repaired,
            "403",
            None,
            50
        )
        .await
        .unwrap()
        .items
        .len(),
        3
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.notification_events
        WHERE source_account_id=$1 AND preview_snippet='missed incoming'"
        )
        .bind(repaired.connection_id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap(),
        1
    );
    assert_eq!(
        deliver_ig("unified-4").await.unwrap().status(),
        StatusCode::OK
    );
    let current = conn_store
        .get_by_id(workspace, bindings[0].connection_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.connection_state, ConnectionState::Connected);
    // A missing connection for a different account requires a retry but
    // must not block the healthy account or duplicate its messages.
    let mixed = json!(["303", "300"].map(|account| json!({
        "id":account,"messaging":[{"sender":{"id":"402"},"recipient":{"id":account},
            "message":{"mid":"mixed-batch","text":"survives sibling failure"}}]
    })));
    for _ in 0..2 {
        assert_eq!(
            deliver_ig_entries(mixed.clone()).await.unwrap().status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        let saved = getrich_db::chat::instagram::history(
            &pool,
            state.crypto.as_ref().unwrap(),
            &current,
            "402",
            None,
            20,
        )
        .await
        .unwrap();
        assert_eq!(saved.items.len(), 1);
        assert_eq!(saved.items[0].text, "survives sibling failure");
    }
    verify_instagram_history(
        &app,
        cookie,
        resumed_revision,
        &pool,
        state.crypto.as_ref().unwrap(),
        &current,
        async |item| deliver_ig_item(item).await.unwrap().status(),
    )
    .await;
    let (id, key) = sqlx::query_as::<_, (uuid::Uuid, String)>(
        "SELECT id, object_key FROM facai.chat_attachments
        WHERE connection_id=$1 AND thread_key='403'",
    )
    .bind(current.connection_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(stored.lock().await.contains_key(&key));
    let withdrawn = json!({"sender":{"id":"403"},"recipient":{"id":"300"},
        "message":{"mid":"gap-photo","is_deleted":true}});
    assert_eq!(
        deliver_ig_item(withdrawn).await.unwrap().status(),
        StatusCode::OK
    );
    assert!(
        getrich_db::chat::media::for_read(&pool, &current, id, None)
            .await
            .is_err()
    );
    getrich_server::chat::media::cleanup(&state).await.unwrap();
    assert!(!stored.lock().await.contains_key(&key));
    use getrich_server::chat::meta_lifecycle::record_meta_request_error;
    for rev in [legacy_revision, revision, resumed_revision] {
        if rev == resumed_revision {
            // Exercise the periodic repair path. A rate limit must leave the
            // grant usable for the next poll, a Graph 190 must retire it.
            use getrich_core::chat::ChatCoreError;
            use getrich_integrations::meta::MetaInstagramChatAdapter;
            use getrich_server::chat::service::ChatCoreService;
            let calls = Arc::new(AtomicUsize::new(0));
            let observed = calls.clone();
            let graph = Router::new().route(
                "/{version}/300/conversations",
                get(move || async move {
                    if observed.fetch_add(1, Ordering::SeqCst) == 0 {
                        (
                            StatusCode::TOO_MANY_REQUESTS,
                            Json(json!({"error":{"code":4}})),
                        )
                    } else {
                        (StatusCode::BAD_REQUEST, Json(json!({"error":{"code":190}})))
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let graph_task =
                tokio::spawn(async move { axum::serve(listener, graph).await.unwrap() });
            let adapter = MetaInstagramChatAdapter::new(Some(base)).unwrap();
            let service = ChatCoreService::new(&state);
            let poll = || Box::pin(service.reconcile_instagram(&current, &adapter, None));
            assert!(matches!(poll().await, Err(ChatCoreError::RateLimited)));
            assert!(matches!(poll().await, Err(ChatCoreError::Unauthorized)));
            assert_eq!(calls.load(Ordering::SeqCst), 2);
            graph_task.abort();
        } else {
            record_meta_request_error(
                &state,
                &current,
                Some(rev),
                &getrich_core::chat::ChatCoreError::Unauthorized,
            )
            .await;
        }
        for (i, original) in bindings.iter().enumerate() {
            let refreshed = conn_store
                .get_by_id(workspace, original.connection_id)
                .await
                .unwrap()
                .unwrap();
            let affected = i < 2 && rev == resumed_revision;
            assert_eq!(
                refreshed.authorization_state,
                if affected {
                    AuthorizationState::Unavailable
                } else {
                    AuthorizationState::Authorized
                }
            );
            if i != 0 {
                assert_eq!(
                    refreshed.auth_generation != original.auth_generation,
                    affected
                );
            }
        }
    }
    assert_eq!(
        deliver_ig("invalid-5").await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let (rev, mut settings) = verification_settings
        .read::<getrich_server::integration_settings::SavedZernioSettings>(Provider::Zernio)
        .await
        .unwrap()
        .unwrap();
    settings.api_key = "replacement-fixture".into();
    getrich_server::chat::zernio_lifecycle::persist_zernio_configuration(
        state.integrations.as_ref().unwrap(),
        Some(rev),
        &settings,
    )
    .await
    .unwrap()
    .unwrap();
    assert_ne!(current_media_scope().await.unwrap(), wa_media);
    task.abort();
}
