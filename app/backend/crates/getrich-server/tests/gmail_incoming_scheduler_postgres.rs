use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::get,
};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore};
use getrich_integrations::gmail::GmailClient;
use getrich_server::{
    gmail_auth::GmailTokenManager,
    gmail_sync::{GmailSyncEngine, supervise_gmail_sync},
    integration_settings::SavedGmailSettings,
};
use serde_json::json;
use sqlx::PgPool;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Semaphore, watch};
use uuid::Uuid;

const CLIENT: &str = "incoming-scheduler-fixture";
const OWNER: &str = "local-preview:incoming-scheduler@example.test";
const A: &str = "slow-incoming@example.test";
const B: &str = "fast-incoming@example.test";
const C: &str = "rebinding-incoming@example.test";

fn tokens(access: &str) -> GmailOAuthTokens {
    GmailOAuthTokens {
        access_token: access.into(),
        refresh_token: "fixture-refresh".into(),
        expires_at_ms: chrono::Utc::now().timestamp_millis() + 3_600_000,
        scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
        token_type: "Bearer".into(),
    }
}
async fn bind(store: &PostgresGmailStore, email: &str, subject: &str, token: &str) -> (Uuid, Uuid) {
    let (ws, acct) = store
        .upsert_account_with_tokens(
            CLIENT,
            &format!("gmail:{email}"),
            email,
            Some(subject),
            None,
            &tokens(token),
        )
        .await
        .unwrap();
    let lease = Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, lease, 180)
            .await
            .unwrap()
    );
    assert!(
        store
            .advance_processed_history_cas(ws, acct, lease, 100, true)
            .await
            .unwrap()
    );
    store.release_sync_lease(ws, acct, lease).await.unwrap();
    (ws, acct)
}

struct Mock {
    a_entered: Semaphore,
    a_release: Semaphore,
    b_ready: AtomicBool,
    b_history_calls: AtomicUsize,
    repair_calls: AtomicUsize,
}
#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_incoming_batches_fair_scheduler_and_notice_e2e() {
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws_a, acct_a) = bind(&store, A, "incoming-sub-a", "slow-token").await;
    let (ws_b, acct_b) = bind(&store, B, "incoming-sub-b", "fast-token").await;
    let (_, old_c) = bind(&store, C, "old-sub-c", "old-c-token").await;
    assert_eq!(
        store
            .enqueue_pubsub_notification_scoped(C, 999, "incoming-stale-c", None, CLIENT)
            .await
            .unwrap(),
        "inserted"
    );
    assert!(
        store
            .disconnect_account(&format!("gmail:{C}"))
            .await
            .unwrap()
    );
    let (ws_c, new_c) = bind(&store, C, "new-sub-c", "new-c-token").await;
    assert_ne!(old_c, new_c);

    let mock = Arc::new(Mock {
        a_entered: Semaphore::new(0),
        a_release: Semaphore::new(0),
        b_ready: AtomicBool::new(false),
        b_history_calls: AtomicUsize::new(0),
        repair_calls: AtomicUsize::new(0),
    });
    let app=Router::new()
        .route("/gmail/v1/users/me/history",get(|State(m):State<Arc<Mock>>,headers:HeaderMap| async move {
            let token=headers.get("authorization").and_then(|v|v.to_str().ok()).unwrap_or("");
            if token=="Bearer slow-token" {
                m.a_entered.add_permits(1);
                m.a_release.acquire().await.unwrap().forget();
                return Json(json!({"historyId":"105","history":[]}));
            }
            if token=="Bearer fast-token" && m.b_ready.load(Ordering::SeqCst) {
                m.b_history_calls.fetch_add(1,Ordering::SeqCst);
                return Json(json!({"historyId":"105","history":[{"id":"105",
                    "messagesAdded":(["incoming-live","incoming-repair","incoming-old","incoming-self"].into_iter().map(|id|json!({"message":{"id":id,"threadId":format!("thread-{id}")}})).collect::<Vec<_>>()),
                    "labelsAdded":[{"message":{"id":"incoming-label-only","threadId":"thread-label-only"},"labelIds":["INBOX"]}]
                }]}));
            }
            Json(json!({"historyId":"100","history":[]}))
        }))
        .route("/gmail/v1/users/me/messages/{id}",get(|State(m):State<Arc<Mock>>,Path(id):Path<String>| async move {
            if id=="incoming-repair" && m.repair_calls.fetch_add(1,Ordering::SeqCst)==0 {
                return (StatusCode::SERVICE_UNAVAILABLE,Json(json!({"error":{"message":"fixture temporary"}})));
            }
            let (labels,from,ms)=match id.as_str(){
                "incoming-old"=>(vec!["INBOX"],"sender@example.test",1700000000000),
                "incoming-self"=>(vec!["INBOX","SENT"],B,chrono::Utc::now().timestamp_millis()-1000),
                _=>(vec!["INBOX","UNREAD"],"sender@example.test",chrono::Utc::now().timestamp_millis()-1000),
            };
            (StatusCode::OK,Json(json!({
                "id":id,"threadId":format!("thread-{id}"),"historyId":"105","labelIds":labels,"internalDate":ms.to_string(),
                "snippet":"fixture","payload":{"mimeType":"text/plain","headers":[{"name":"From","value":from},{"name":"To","value":B},{"name":"Subject","value":id}],"body":{"data":"dGVzdA"}}
            })))
        }))
        .with_state(mock.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let settings = SavedGmailSettings {
        enabled: true,
        client_id: CLIENT.into(),
        client_secret: "fixture".into(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: true,
        tracking_enabled: false,
    };
    let (_settings_tx, settings_rx) = watch::channel(Some(settings));
    let (stop_tx, stop_rx) = watch::channel(false);
    let engine = Arc::new(
        GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new())
            .with_notification_context("local-preview", OWNER),
    );
    assert_eq!(
        store
            .enqueue_pubsub_notification_scoped(A, 105, "incoming-a", None, CLIENT)
            .await
            .unwrap(),
        "inserted"
    );
    let supervisor = tokio::spawn(supervise_gmail_sync(
        engine,
        settings_rx,
        Some(origin),
        stop_rx,
    ));
    tokio::time::timeout(Duration::from_secs(15), mock.a_entered.acquire())
        .await
        .expect("slow A entered")
        .unwrap()
        .forget();

    // Multiple B pushes, including duplicate delivery, arrive while A's real
    // provider read is blocked. B must independently make progress.
    mock.b_ready.store(true, Ordering::SeqCst);
    for key in ["incoming-b1", "incoming-b2", "incoming-b3"] {
        assert_eq!(
            store
                .enqueue_pubsub_notification_scoped(B, 105, key, None, CLIENT)
                .await
                .unwrap(),
            "inserted"
        );
    }
    assert_eq!(
        store
            .enqueue_pubsub_notification_scoped(B, 105, "incoming-b1", None, CLIENT)
            .await
            .unwrap(),
        "duplicate"
    );
    tokio::time::timeout(Duration::from_secs(15),async {
        loop {
            let done:i64=sqlx::query_scalar("SELECT count(*) FROM facai.gmail_pubsub_notifications WHERE message_id IN ('incoming-b1','incoming-b2','incoming-b3') AND status='done'").fetch_one(&pool).await.unwrap();
            if done==3 {break;}
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }).await.expect("B completed while A blocked");
    assert_eq!(
        store
            .get_sync_state(ws_a, acct_a)
            .await
            .unwrap()
            .unwrap()
            .history_id,
        Some(100)
    );
    assert_eq!(
        store
            .get_sync_state(ws_b, acct_b)
            .await
            .unwrap()
            .unwrap()
            .history_id,
        Some(105)
    );
    assert_eq!(
        mock.b_history_calls.load(Ordering::SeqCst),
        1,
        "batch of three pushes makes one history request"
    );
    let event_titles:Vec<String>=sqlx::query_scalar("SELECT title_label FROM facai.notification_events WHERE recipient_subject=$1 AND kind='mail_new' ORDER BY title_label").bind(OWNER).fetch_all(&pool).await.unwrap();
    assert_eq!(
        event_titles,
        vec!["incoming-live".to_string(), "incoming-repair".to_string()]
    );
    let jobs:i64=sqlx::query_scalar("SELECT count(*) FROM facai.background_jobs j JOIN facai.notification_events e ON j.payload->>'eventId'=e.id::text WHERE j.queue='notifications' AND e.recipient_subject=$1 AND e.target_payload->>'threadId' IS NOT NULL AND e.source_account_id=$2").bind(OWNER).bind(store.mail_notification_account_id(&format!("gmail:{B}"))).fetch_one(&pool).await.unwrap();
    assert_eq!(jobs, 2);

    tokio::time::timeout(Duration::from_secs(15),async {
        loop {
            let ignored:bool=sqlx::query_scalar("SELECT status='ignored' FROM facai.gmail_pubsub_notifications WHERE message_id='incoming-stale-c' AND account_id=$1").bind(old_c).fetch_one(&pool).await.unwrap();
            if ignored {break;}
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }).await.expect("stale queued generation ignored");
    assert_eq!(
        store
            .get_sync_state(ws_c, new_c)
            .await
            .unwrap()
            .unwrap()
            .observed_latest_history_id,
        Some(100)
    );

    mock.a_release.add_permits(1);
    stop_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(15), supervisor)
        .await
        .unwrap()
        .unwrap();
    provider.abort();
}
