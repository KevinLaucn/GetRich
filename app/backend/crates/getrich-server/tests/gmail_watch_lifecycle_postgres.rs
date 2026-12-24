use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    routing::{get, post},
};
use chrono::{Duration, Utc};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore};
use getrich_integrations::gmail::GmailClient;
use getrich_server::{
    gmail_auth::GmailTokenManager, gmail_sync::GmailSyncEngine,
    integration_settings::SavedGmailSettings,
};
use serde_json::json;
use sqlx::PgPool;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use uuid::Uuid;

#[derive(Default)]
struct Mock {
    watch_calls: AtomicUsize,
    history_calls: AtomicUsize,
    watch_mode: AtomicUsize,
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_watch_lifecycle_and_history_fallback_e2e() {
    let pool = PgPool::connect(&std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").unwrap())
        .await
        .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let mut saved = SavedGmailSettings {
        enabled: true,
        client_id: "watch-lifecycle-client".into(),
        client_secret: "fixture".into(),
        pubsub_project_id: Some("project".into()),
        pubsub_topic: Some("mail".into()),
        pubsub_subscription: Some("push".into()),
        pubsub_audience: Some("https://fixture.test/hooks".into()),
        pubsub_service_account_email: Some("push@fixture.test".into()),
        pubsub_enabled: true,
        sync_enabled: true,
        tracking_enabled: false,
    };
    let grant = "gmail:watch-lifecycle@example.test";
    let tokens = GmailOAuthTokens {
        access_token: "access".into(),
        refresh_token: "refresh".into(),
        expires_at_ms: Utc::now().timestamp_millis() + 3_600_000,
        scopes: vec![],
        token_type: "Bearer".into(),
    };
    let (ws, acct) = store
        .upsert_account_with_tokens(
            &saved.client_id,
            grant,
            "watch-lifecycle@example.test",
            Some("watch-lifecycle-sub"),
            None,
            &tokens,
        )
        .await
        .unwrap();
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();
    let mock = Arc::new(Mock::default());
    let app = Router::new()
        .route("/gmail/v1/users/me/profile", get(|| async { Json(json!({"emailAddress":"watch-lifecycle@example.test","historyId":"100"})) }))
        .route("/gmail/v1/users/me/messages", get(|| async { Json(json!({"messages":[]})) }))
        .route("/gmail/v1/users/me/watch", post(|State(m): State<Arc<Mock>>| async move {
            m.watch_calls.fetch_add(1, Ordering::SeqCst);
            match m.watch_mode.load(Ordering::SeqCst) {
                1 => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":{"message":"temporary"}}))),
                2 => (StatusCode::OK, Json(json!({"expiration":(Utc::now()+Duration::days(7)).timestamp_millis().to_string()}))),
                _ => (StatusCode::OK, Json(json!({"historyId":"120","expiration":(Utc::now()+Duration::days(7)).timestamp_millis().to_string()}))),
            }
        }))
        .route("/gmail/v1/users/me/history", get(|State(m):State<Arc<Mock>>| async move {
            m.history_calls.fetch_add(1, Ordering::SeqCst);
            Json(json!({"historyId":"110","history":[]}))
        }))
        .with_state(mock.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let (cfg_tx, cfg_rx) = tokio::sync::watch::channel(Some(saved.clone()));
    let engine = GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new())
        .with_watch_lifecycle(Arc::new(tokio::sync::Mutex::new(())), cfg_rx);
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let first = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert!(first.watch_renewed_at.is_some() && first.watch_expiration.is_some());
    assert_eq!(first.history_id, Some(110));
    assert_eq!(first.observed_latest_history_id, Some(120));
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    assert_eq!(mock.watch_calls.load(Ordering::SeqCst), 1);
    // Age renewal, not expiry; daily renewal is independent of seven-day expiry.
    sqlx::query("UPDATE facai.gmail_mailbox_sync SET watch_renewed_at=clock_timestamp()-interval '25 hours' WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).execute(&pool).await.unwrap();
    mock.watch_mode.store(1, Ordering::SeqCst);
    let before_hist = mock.history_calls.load(Ordering::SeqCst);
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let failed = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(failed.watch_expiration, first.watch_expiration);
    assert!(failed.watch_last_error.is_some());
    assert!(mock.history_calls.load(Ordering::SeqCst) > before_hist);
    mock.watch_mode.store(2, Ordering::SeqCst);
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let malformed = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(
        malformed.watch_last_error.as_deref(),
        Some("invalid_watch_response")
    );
    assert_eq!(malformed.watch_expiration, first.watch_expiration);
    mock.watch_mode.store(0, Ordering::SeqCst);
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    assert!(
        store
            .get_sync_state(ws, acct)
            .await
            .unwrap()
            .unwrap()
            .watch_last_error
            .is_none()
    );
    assert_eq!(mock.watch_calls.load(Ordering::SeqCst), 4);
    saved.pubsub_enabled = false;
    cfg_tx.send_replace(Some(saved.clone()));
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    assert_eq!(
        store
            .get_sync_state(ws, acct)
            .await
            .unwrap()
            .unwrap()
            .watch_last_error
            .as_deref(),
        Some("watch_disabled")
    );
    assert_eq!(mock.watch_calls.load(Ordering::SeqCst), 4);
    saved.pubsub_enabled = true;
    cfg_tx.send_replace(Some(saved.clone()));
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    assert_eq!(mock.watch_calls.load(Ordering::SeqCst), 5);
    // Reauthorization invalidates the previous lease and all observation writes.
    let old_lease = Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, old_lease, 180)
            .await
            .unwrap()
    );
    store
        .upsert_account_with_tokens(
            &saved.client_id,
            grant,
            "watch-lifecycle@example.test",
            Some("watch-lifecycle-sub"),
            None,
            &tokens,
        )
        .await
        .unwrap();
    assert!(
        !store
            .update_watch_state_with_client_cas(
                ws,
                acct,
                old_lease,
                Utc::now() + Duration::days(7),
                "projects/project/topics/mail",
                &saved.client_id,
                999
            )
            .await
            .unwrap()
    );
    assert!(
        !store
            .record_observed_history_id_cas(ws, acct, old_lease, 999)
            .await
            .unwrap()
    );
    let rebound = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert!(rebound.watch_renewed_at.is_none() && rebound.watch_expiration.is_none());
    assert_ne!(rebound.observed_latest_history_id, Some(999));
    server.abort();
}
