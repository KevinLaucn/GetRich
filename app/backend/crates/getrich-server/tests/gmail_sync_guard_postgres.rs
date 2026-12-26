use axum::{
    Json, Router,
    extract::{Path, State},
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
use serde_json::{Value, json};
use sqlx::PgPool;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::sync::Semaphore;
use uuid::Uuid;

struct Mock {
    mode: AtomicUsize,
    detail_deleted_calls: AtomicUsize,
    detail_repair_calls: AtomicUsize,
    refresh_calls: AtomicUsize,
    history_entered: Semaphore,
    history_release: Semaphore,
}

fn saved() -> SavedGmailSettings {
    SavedGmailSettings {
        enabled: true,
        client_id: "scan-guard-client".into(),
        client_secret: "fixture".into(),
        pubsub_project_id: None,
        pubsub_topic: None,
        pubsub_subscription: None,
        pubsub_audience: None,
        pubsub_service_account_email: None,
        pubsub_enabled: false,
        sync_enabled: true,
        tracking_enabled: false,
    }
}

fn tokens(access: &str) -> GmailOAuthTokens {
    GmailOAuthTokens {
        access_token: access.into(),
        refresh_token: "fixture-refresh".into(),
        expires_at_ms: Utc::now().timestamp_millis() + 3_600_000,
        scopes: vec![],
        token_type: "Bearer".into(),
    }
}

fn fixture_message(id: &str, hid: u64) -> Value {
    json!({
        "id": id, "thread_id": format!("thread-{id}"), "date": 1700000000,
        "from": [{"email":"sender@example.test"}], "to": [{"email":"scan-guard@example.test"}],
        "subject":"Fixture", "direction":"inbound", "label_ids":["INBOX"],
        "gmail_history_id": hid.to_string(), "unread":true, "starred":false,
        "gmail_internal_date_ms":"1700000000000"
    })
}

async fn is_deleted(pool: &PgPool, ws: Uuid, acct: Uuid, id: &str) -> bool {
    sqlx::query_scalar(
        "SELECT deleted_at IS NOT NULL FROM facai.gmail_message_sync_snapshot($1, $2, $3)",
    )
    .bind(ws)
    .bind(acct)
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_scan_evidence_and_late_revocation_e2e() {
    let db_url =
        std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated PostgreSQL fixture");
    let pool = PgPool::connect(&db_url).await.unwrap();
    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let store = PostgresGmailStore::new(pool.clone(), crypto);
    let saved = saved();
    let grant = "gmail:scan-guard@example.test";
    let email = "scan-guard@example.test";
    let (ws, acct) = store
        .upsert_account_with_tokens(
            &saved.client_id,
            grant,
            email,
            Some("scan-guard-sub"),
            None,
            &tokens("old-access"),
        )
        .await
        .unwrap();

    for id in ["deleted", "present-but-503", "unseen-present"] {
        store
            .upsert_archived_message(
                ws,
                acct,
                &fixture_message(id, 50),
                Utc::now() - Duration::hours(1),
            )
            .await
            .unwrap();
    }

    let mock = Arc::new(Mock {
        mode: AtomicUsize::new(0),
        detail_deleted_calls: AtomicUsize::new(0),
        detail_repair_calls: AtomicUsize::new(0),
        refresh_calls: AtomicUsize::new(0),
        history_entered: Semaphore::new(0),
        history_release: Semaphore::new(0),
    });
    let app = Router::new()
        .route("/token", post(|State(m): State<Arc<Mock>>| async move {
            m.refresh_calls.fetch_add(1, Ordering::SeqCst);
            Json(json!({"access_token":"refreshed-access","expires_in":3600,"token_type":"Bearer"}))
        }))
        .route("/gmail/v1/users/me/profile", get(|| async { Json(json!({"emailAddress": "scan-guard@example.test", "historyId":"100"})) }))
        .route("/gmail/v1/users/me/messages", get(|| async { Json(json!({"messages":[{"id":"present-but-503", "threadId":"thread-present-but-503"}]})) }))
        .route("/gmail/v1/users/me/messages/{id}", get(
            |State(m): State<Arc<Mock>>, Path(id): Path<String>| async move {
                if id == "deleted" {
                    m.detail_deleted_calls.fetch_add(1, Ordering::SeqCst);
                    return (StatusCode::NOT_FOUND, Json(json!({"error":{"message":"not found"}})));
                }
                if id == "present-but-503" {
                    m.detail_repair_calls.fetch_add(1, Ordering::SeqCst);
                    if m.mode.load(Ordering::SeqCst) != 4 {
                        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":{"message":"temporary"}})));
                    }
                }
                (StatusCode::OK, Json(json!({
                    "id": id, "threadId":format!("thread-{id}"), "historyId":"101",
                    "labelIds":["INBOX"], "internalDate":"1700000000000",
                    "payload":{"mimeType":"text/plain","headers":[{"name":"From","value":"sender@example.test"},{"name":"To","value":"scan-guard@example.test"}],"body":{"data":"dGVzdA"}}
                })))
            }))
        .route("/gmail/v1/users/me/history", get(|State(m): State<Arc<Mock>>| async move {
            match m.mode.load(Ordering::SeqCst) {
                0 => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":{"message":"temporary history failure"}}))),
                2 => {
                    m.history_entered.add_permits(1);
                    m.history_release.acquire().await.unwrap().forget();
                    (StatusCode::UNAUTHORIZED, Json(json!({"error":{"message":"old token"}})))
                }
                3 => (StatusCode::UNAUTHORIZED, Json(json!({"error":{"message":"current access expired"}}))),
                _ => (StatusCode::OK, Json(json!({"historyId":"110","history":[]}))),
            }
        }))
        .with_state(mock.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let client = GmailClient::new();
    let manager = GmailTokenManager::new();
    let engine = GmailSyncEngine::new(store.clone(), client.clone(), manager.clone());
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();

    // Failed replay cannot delete anything or clear the durable scan proof.
    assert!(
        engine
            .sync_account(&saved, Some(&origin), &account)
            .await
            .is_err()
    );
    let pending = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert!(pending.bootstrap_list_complete);
    assert_eq!(pending.baseline_history_id, Some(100));
    assert_eq!(pending.history_id, None);
    assert_eq!(mock.detail_deleted_calls.load(Ordering::SeqCst), 0);
    assert!(!is_deleted(&pool, ws, acct, "deleted").await);
    assert!(!is_deleted(&pool, ws, acct, "present-but-503").await);

    // A superseded lease cannot record seen IDs, confirm absence, or finish.
    let stale = Uuid::new_v4();
    assert!(
        !store
            .record_scan_seen(
                ws,
                acct,
                stale,
                pending.scan_generation,
                &["deleted".into()]
            )
            .await
            .unwrap()
    );
    assert!(
        !store
            .confirm_scan_absence(ws, acct, stale, pending.scan_generation, "deleted")
            .await
            .unwrap()
    );
    assert!(
        !store
            .finish_scan(ws, acct, stale, pending.scan_generation, 110)
            .await
            .unwrap()
    );

    // A concurrent newer receipt is not eligible for inferred deletion.
    let newer_observed_at = Utc::now();
    store
        .upsert_archived_message(ws, acct, &fixture_message("newer", 105), newer_observed_at)
        .await
        .unwrap();
    mock.mode.store(1, Ordering::SeqCst);
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let completed = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(completed.history_id, Some(110));
    assert!(!completed.bootstrap_list_complete);
    assert_eq!(completed.baseline_history_id, None);
    assert!(is_deleted(&pool, ws, acct, "deleted").await);
    assert!(!is_deleted(&pool, ws, acct, "present-but-503").await);
    assert!(!is_deleted(&pool, ws, acct, "unseen-present").await);
    assert!(!is_deleted(&pool, ws, acct, "newer").await);

    // Cursor already converged; Gmail returns an empty history page, and only
    // the durable repair obligation causes one detail request. Its success must
    // immediately settle repair_needed, not leave it stale until the next sync.
    assert_eq!(completed.sync_status, "repair_needed");
    assert_eq!(completed.unresolved_bad_messages, 1);
    let before_repair = mock.detail_repair_calls.load(Ordering::SeqCst);
    mock.mode.store(4, Ordering::SeqCst);
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let repaired = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(repaired.history_id, completed.history_id);
    assert_eq!(repaired.sync_status, "idle");
    assert_eq!(repaired.unresolved_bad_messages, 0);
    assert_eq!(
        mock.detail_repair_calls.load(Ordering::SeqCst),
        before_repair + 1
    );

    // A valid token belonging to another configured client must never be reused.
    let mut mismatched = saved.settings(Some(origin.clone()));
    mismatched.client_id = "different-client".into();
    assert!(
        manager
            .get_valid_access_token(&store, &client, &mismatched, ws, acct, false)
            .await
            .is_err()
    );

    // Hold the old provider request, explicitly reauthorize, then deliver its 401.
    mock.mode.store(2, Ordering::SeqCst);
    let sync = engine.sync_account(&saved, Some(&origin), &account);
    tokio::pin!(sync);
    tokio::select! {
        permit = mock.history_entered.acquire() => permit.unwrap().forget(),
        result = &mut sync => panic!("sync returned before late-response fixture: {result:?}"),
    }
    let (_, rebound) = store
        .upsert_account_with_tokens(
            &saved.client_id,
            grant,
            email,
            Some("scan-guard-sub"),
            None,
            &tokens("new-access"),
        )
        .await
        .unwrap();
    assert_eq!(rebound, acct);
    mock.history_release.add_permits(1);
    assert!(sync.await.is_err());
    let creds = store.read_credentials(ws, acct).await.unwrap().unwrap();
    assert_eq!(creds.auth_state, "active");
    assert_eq!(creds.tokens.access_token, "new-access");
    assert_eq!(mock.refresh_calls.load(Ordering::SeqCst), 0);

    // A 401 from the current authorization forces exactly one refresh and a
    // resumable retry, without falsely marking that mailbox revoked.
    mock.mode.store(3, Ordering::SeqCst);
    let err = engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap_err();
    assert_eq!(err.code, "gmail_access_token_refreshed");
    assert_eq!(mock.refresh_calls.load(Ordering::SeqCst), 1);
    let refreshed = store.read_credentials(ws, acct).await.unwrap().unwrap();
    assert_eq!(refreshed.auth_state, "active");
    assert_eq!(refreshed.tokens.access_token, "refreshed-access");
    mock.mode.store(1, Ordering::SeqCst);
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    // Row-level repair evidence must be closed atomically only by an applied
    // authoritative fetch. Older response or replaced lease cannot clear it.
    let lease = Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, lease, 180)
            .await
            .unwrap()
    );
    // Anchor to the actual stored observation, not wall-clock duration.
    // The intervening network, reauthorization and repair operations can
    // legitimately take longer than one second.
    let old_request = newer_observed_at - Duration::seconds(1);
    assert!(
        store
            .record_bad_message(ws, acct, lease, "newer", "fixture_error", None, old_request)
            .await
            .unwrap()
    );
    let unresolved = || {
        sqlx::query_scalar::<_, bool>(
            "SELECT resolved_at IS NULL FROM facai.gmail_bad_messages
         WHERE workspace_id=$1 AND account_id=$2 AND external_message_id='newer'",
        )
        .bind(ws)
        .bind(acct)
        .fetch_one(&pool)
    };
    let guarded_msg = |history: u64, before: chrono::DateTime<Utc>, token: Uuid| {
        let mut msg = fixture_message("newer", history);
        msg["expected_lease_token"] = json!(token.to_string());
        msg["repair_observed_before"] = json!(before.to_rfc3339());
        msg
    };

    // Existing newer message state beats older full body or older delete.
    store
        .upsert_archived_message(ws, acct, &guarded_msg(104, Utc::now(), lease), Utc::now())
        .await
        .unwrap();
    assert!(unresolved().await.unwrap());
    store
        .mark_archived_message_deleted_with_lease(ws, acct, "newer", Utc::now(), lease, 104)
        .await
        .unwrap();
    assert!(!is_deleted(&pool, ws, acct, "newer").await);
    assert!(unresolved().await.unwrap());

    // A same-version fetch started before a newer stored observation is
    // explicitly fenced: it cannot replace labels/body or clear repair.
    // A subsequent authoritative read can resolve the pending failure.
    let stale = store
        .upsert_archived_message(ws, acct, &guarded_msg(105, old_request, lease), Utc::now())
        .await
        .expect_err("same-history old observation must be fenced");
    assert!(
        matches!(stale, getrich_db::pool::DbError::Sqlx(sqlx::Error::Database(ref err))
        if err.code().as_deref() == Some("40001") && err.message() == "stale_gmail_observation")
    );
    assert!(unresolved().await.unwrap());
    store
        .upsert_archived_message(ws, acct, &guarded_msg(105, Utc::now(), lease), Utc::now())
        .await
        .unwrap();
    assert!(!unresolved().await.unwrap());
    assert!(
        store
            .record_bad_message(ws, acct, lease, "newer", "old_error", None, old_request)
            .await
            .unwrap()
    );
    assert!(
        !unresolved().await.unwrap(),
        "late old error cannot reopen repair"
    );

    // Simulate OAuth rebind/new worker replacing the lease in a locked row
    // while the old worker attempts an upsert. The old EXISTS-only read could
    // pass while this transaction is uncommitted.
    let replacement = Uuid::new_v4();
    let mut replace_tx = pool.begin().await.unwrap();
    sqlx::query("UPDATE facai.gmail_mailbox_sync SET sync_lease_token=$3, sync_lease_until=clock_timestamp()+interval '180 seconds' WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).bind(replacement).execute(&mut *replace_tx).await.unwrap();
    let stale_msg = guarded_msg(106, Utc::now(), lease);
    let stale_upsert = store.upsert_archived_message(ws, acct, &stale_msg, Utc::now());
    tokio::pin!(stale_upsert);
    tokio::select! {
        result = &mut stale_upsert => panic!("old worker bypassed locked lease row: {result:?}"),
        _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
    }
    replace_tx.commit().await.unwrap();
    assert!(stale_upsert.await.is_err());
    assert!(
        !store
            .record_bad_message(ws, acct, lease, "newer", "stale", None, Utc::now())
            .await
            .unwrap()
    );
    assert!(
        store
            .mark_archived_message_deleted_with_lease(ws, acct, "newer", Utc::now(), lease, 106)
            .await
            .is_err()
    );
    assert!(!is_deleted(&pool, ws, acct, "newer").await);
    assert!(!unresolved().await.unwrap());

    // A slow bootstrap page may complete only a prefix before yielding.
    // Re-read the persisted state as the next worker, not an in-memory copy.
    assert!(
        store
            .save_scan_baseline_cas(ws, acct, replacement, Some(106), true, None)
            .await
            .unwrap()
    );
    let generation = store
        .get_sync_state(ws, acct)
        .await
        .unwrap()
        .unwrap()
        .scan_generation;
    assert!(
        store
            .save_bootstrap_work_cas(
                ws,
                acct,
                replacement,
                generation,
                None,
                "same-page",
                "first-message"
            )
            .await
            .unwrap()
    );
    let resumed = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(resumed.bootstrap_work_digest.as_deref(), Some("same-page"));
    assert_eq!(
        resumed.bootstrap_work_after_id.as_deref(),
        Some("first-message")
    );
    assert!(!resumed.bootstrap_list_complete);
    assert!(
        !store
            .save_bootstrap_work_cas(ws, acct, lease, generation, None, "stale-page", "stale-id")
            .await
            .unwrap()
    );
    // Persisted continuation trail survives a fresh read/new worker slice.
    assert!(
        store
            .save_bootstrap_page_token_cas(ws, acct, replacement, generation, Some("A"))
            .await
            .unwrap()
    );
    assert!(
        store
            .save_bootstrap_page_token_cas(ws, acct, replacement, generation, Some("B"))
            .await
            .unwrap()
    );
    let resumed = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(resumed.bootstrap_page_trail, vec!["A", "B"]);
    assert!(resumed.bootstrap_work_digest.is_none());
    assert!(
        !store
            .save_bootstrap_work_cas(
                ws,
                acct,
                replacement,
                generation,
                Some("A"),
                "old",
                "stale-id"
            )
            .await
            .unwrap()
    );
    assert!(
        store
            .save_scan_baseline_cas(ws, acct, replacement, None, false, None)
            .await
            .unwrap()
    );
    let reset = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert!(reset.bootstrap_page_trail.is_empty());
    assert!(!reset.bootstrap_list_complete);

    // A NULL expiry is not an active lease.
    sqlx::query("UPDATE facai.gmail_mailbox_sync SET sync_lease_until=NULL WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).execute(&pool).await.unwrap();
    assert!(
        store
            .upsert_archived_message(
                ws,
                acct,
                &guarded_msg(106, Utc::now(), replacement),
                Utc::now()
            )
            .await
            .is_err()
    );
    assert!(
        !store
            .record_bad_message(ws, acct, replacement, "newer", "expired", None, Utc::now())
            .await
            .unwrap()
    );
    store
        .release_sync_lease(ws, acct, replacement)
        .await
        .unwrap();
    server.abort();
}
