// A real decoded Gmail History response, loopback provider and isolated
// PostgreSQL archive prove generic changes cannot advance a cursor unseen.
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::get,
};
use chrono::Utc;
use getrich_core::crypto::CredentialCrypto;
use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore};
use getrich_integrations::gmail::GmailClient;
use getrich_server::{
    gmail_auth::GmailTokenManager, gmail_sync::GmailSyncEngine,
    integration_settings::SavedGmailSettings,
};
use serde_json::json;
use sqlx::PgPool;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::Mutex;
use uuid::Uuid;

type ProviderCalls = Arc<Mutex<Vec<(String, String)>>>;
type ReceiptStatus = (
    Option<chrono::DateTime<Utc>>,
    Option<chrono::DateTime<Utc>>,
    Option<String>,
);

async fn receipt_status(pool: &PgPool, app: &str, acct: Uuid) -> ReceiptStatus {
    sqlx::query_as("SELECT last_received_at,last_history_sync_at,history_id_text FROM facai.gmail_batch_sync_status_v3($1,ARRAY[$2]::uuid[])")
        .bind(app).bind(acct).fetch_one(pool).await.unwrap()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via run-rust-postgres.sh"]
async fn gmail_generic_history_only_is_persisted_before_checkpoint_without_false_notice() {
    const APP: &str = "generic-history-fixture";
    const MAIL: &str = "generic-history@example.test";
    const OWNER: &str = "local-preview:generic-history@example.test";
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws, acct) = store
        .upsert_account_with_tokens(
            APP,
            &format!("gmail:{MAIL}"),
            MAIL,
            Some("generic-history-sub"),
            None,
            &GmailOAuthTokens {
                access_token: "fixture-access".into(),
                refresh_token: "fixture-refresh".into(),
                expires_at_ms: Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
                token_type: "Bearer".into(),
            },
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
    for id in ["generic-existing", "delete-overlap", "label-overlap"] {
        store
            .upsert_archived_message(
                ws,
                acct,
                &json!({
                    "id":id,"thread_id":format!("th-{id}"),"date":1700000000,
                    "gmail_history_id":"100","direction":"inbound","label_ids":["INBOX","UNREAD"],
                    "unread":true,"subject":"fixture","body_text":"old body"
                }),
                Utc::now() - chrono::Duration::hours(1),
            )
            .await
            .unwrap();
    }
    // Exercise the real PostgreSQL guard with an app clock deliberately
    // ahead of the database. A future request start must remain fail-closed;
    // the production engine now obtains the start timestamp from the same
    // database query that confirms the existing message.
    let lease = Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, lease, 180)
            .await
            .unwrap()
    );
    let db_started = store
        .active_archived_message_observation_start(ws, acct, "label-overlap")
        .await
        .unwrap()
        .expect("seeded active label message");
    let db_clock = sqlx::query_scalar::<_, chrono::DateTime<Utc>>("SELECT clock_timestamp()")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(
        db_started <= db_clock,
        "the read start must use the database clock domain"
    );
    let skewed_started = db_clock + chrono::Duration::minutes(1);
    let labels = vec!["INBOX".into(), "STARRED".into()];
    assert_eq!(
        store
            .apply_label_snapshot_guarded(
                ws,
                acct,
                lease,
                "label-overlap",
                105,
                skewed_started,
                &labels
            )
            .await
            .unwrap(),
        "full_required",
        "a future app-clock timestamp must not bypass the guard"
    );
    // Confirm fixture eligibility independently of the engine: the same DB
    // clock start and original version/labels must be accepted without
    // inventing a new provider state. Leave version at 100 so the real History
    // read below still exercises the changed label transition.
    let unchanged_labels = vec!["INBOX".into(), "UNREAD".into()];
    let result = store
        .apply_label_snapshot_guarded(
            ws,
            acct,
            lease,
            "label-overlap",
            100,
            db_started,
            &unchanged_labels,
        )
        .await
        .unwrap();
    assert!(
        matches!(result.as_str(), "applied" | "unchanged"),
        "seed must contain a complete active archive body eligible for a label-only refresh; got {result}"
    );
    store.release_sync_lease(ws, acct, lease).await.unwrap();
    // Receipt dates are Gmail internalDate, not today's ingest time or
    // notification eligibility. Keep a newer known message and another
    // independent mailbox while the first increment backfills older mail.
    let now_secs = Utc::now().timestamp();
    let latest_before = now_secs - 2;
    let old_date = now_secs - 10;
    let read_date = now_secs - 1;
    let (other_ws, other_acct) = store
        .upsert_account_with_tokens(
            APP,
            "gmail:other-generic-history@example.test",
            "other-generic-history@example.test",
            Some("other-generic-history-sub"),
            None,
            &GmailOAuthTokens {
                access_token: "other-fixture-access".into(),
                refresh_token: "other-fixture-refresh".into(),
                expires_at_ms: Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
                token_type: "Bearer".into(),
            },
        )
        .await
        .unwrap();
    for (w, a, id, date) in [
        (ws, acct, "known-newest", latest_before),
        (other_ws, other_acct, "other-newest", now_secs - 30),
    ] {
        store
            .upsert_archived_message(
                w,
                a,
                &json!({
                    "id":id,"thread_id":format!("th-{id}"),"date":date,
                    "gmail_history_id":"100","direction":"inbound","label_ids":["INBOX"],
                    "unread":false,"subject":"fixture","body_text":"known body"
                }),
                Utc::now(),
            )
            .await
            .unwrap();
    }
    let initial = receipt_status(&pool, APP, acct).await;
    let other_initial = receipt_status(&pool, APP, other_acct).await;
    assert_eq!(initial.0.unwrap().timestamp(), latest_before);
    assert_eq!(other_initial.0.unwrap().timestamp(), now_secs - 30);
    let calls = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let router=Router::new()
       .route("/gmail/v1/users/me/history",get(|Query(q):Query<HashMap<String,String>>|async move {
            if q.get("startHistoryId").is_some_and(|v| v == "105") {
                return Json(json!({"historyId":"106","history":[{"id":"106",
                    "messagesAdded":[{"message":{"id":"new-already-read"}}]
                }]}));
            }
            Json(json!({"historyId":"105","history":[{"id":"105",
                "messages":[{"id":"generic-only"},{"id":"generic-only"},{"id":"generic-existing"},
                    {"id":"delete-overlap"},{"id":"label-overlap"},{"id":"actual-added"}],
                "messagesAdded":[{"message":{"id":"actual-added"}}],
                "messagesDeleted":[{"message":{"id":"delete-overlap"}}],
                "labelsRemoved":[{"message":{"id":"label-overlap"},"labelIds":["UNREAD"]}]
            }]}))
       }))
       .route("/gmail/v1/users/me/messages/{id}",get(move |State(calls):State<ProviderCalls>,Path(id):Path<String>,Query(q):Query<HashMap<String,String>>|async move{
           let format=q.get("format").cloned().unwrap_or_default();
           calls.lock().await.push((id.clone(),format.clone()));
           if format=="minimal" {
               return Json(json!({"id":id,"historyId":"105","labelIds":["INBOX","STARRED"]}));
           }
           let labels=if id=="generic-existing" || id=="label-overlap" {vec!["INBOX","STARRED"]} else if id=="new-already-read" {vec!["INBOX"]} else {vec!["INBOX","UNREAD"]};
           let date = if id == "new-already-read" { read_date } else { old_date };
           let history = if id == "new-already-read" { "106" } else { "105" };
           Json(json!({"id":id,"threadId":format!("th-{id}"),"historyId":history,
             "labelIds":labels,"internalDate":(date*1000).to_string(),
             "snippet":"fixture","payload":{"mimeType":"text/plain","headers":[
                 {"name":"From","value":"sender@example.test"},{"name":"To","value":MAIL},
                 {"name":"Subject","value":id}],"body":{"data":"dGVzdA"}}}))
       })).with_state(calls.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();
    let saved = SavedGmailSettings {
        enabled: true,
        client_id: APP.into(),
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
    GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new())
        .with_notification_context("local-preview", OWNER)
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    assert_eq!(
        store
            .get_sync_state(ws, acct)
            .await
            .unwrap()
            .unwrap()
            .history_id,
        Some(105)
    );
    let mut got = calls.lock().await.clone();
    got.sort();
    assert_eq!(
        got,
        vec![
            (String::from("actual-added"), String::from("full")),
            ("generic-existing".into(), "full".into()),
            ("generic-only".into(), "full".into()),
            ("label-overlap".into(), "minimal".into()),
        ],
        "one authoritative read per applicable ID; deletion needs no detail fetch"
    );
    let exists:bool=sqlx::query_scalar("SELECT message_exists AND deleted_at IS NULL FROM facai.gmail_message_sync_snapshot($1,$2,'generic-only')")
        .bind(ws).bind(acct).fetch_one(&pool).await.unwrap();
    assert!(exists);
    let deleted:bool=sqlx::query_scalar("SELECT deleted_at IS NOT NULL FROM facai.gmail_message_sync_snapshot($1,$2,'delete-overlap')")
        .bind(ws).bind(acct).fetch_one(&pool).await.unwrap();
    assert!(deleted);
    let labels: Vec<String> = sqlx::query_scalar(
        "SELECT gmail_label_ids FROM facai.gmail_message_sync_snapshot($1,$2,'generic-existing')",
    )
    .bind(ws)
    .bind(acct)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(labels, vec!["INBOX", "STARRED"]);
    let label_overlap: Vec<String> = sqlx::query_scalar(
        "SELECT gmail_label_ids FROM facai.gmail_message_sync_snapshot($1,$2,'label-overlap')",
    )
    .bind(ws)
    .bind(acct)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(label_overlap, vec!["INBOX", "STARRED"]);
    let notices: Vec<String>=sqlx::query_scalar("SELECT title_label FROM facai.notification_events WHERE recipient_subject=$1 AND kind='mail_new'")
        .bind(OWNER).fetch_all(&pool).await.unwrap();
    assert_eq!(notices, vec!["actual-added"]);
    let after_old = receipt_status(&pool, APP, acct).await;
    assert_eq!(
        after_old.0, initial.0,
        "older backfill and label changes must not replace the newest receipt"
    );
    assert!(after_old.1.unwrap() > initial.1.unwrap());
    assert_eq!(after_old.2.as_deref(), Some("105"));
    assert_eq!(receipt_status(&pool, APP, other_acct).await, other_initial);

    GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new())
        .with_notification_context("local-preview", OWNER)
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let after_read = receipt_status(&pool, APP, acct).await;
    assert_eq!(
        after_read.0.unwrap().timestamp(),
        read_date,
        "already-read new mail still advances the receipt date"
    );
    assert!(after_read.1.unwrap() > after_old.1.unwrap());
    assert_eq!(after_read.2.as_deref(), Some("106"));
    assert_eq!(receipt_status(&pool, APP, other_acct).await, other_initial);
    let notices_after: Vec<String> = sqlx::query_scalar("SELECT title_label FROM facai.notification_events WHERE recipient_subject=$1 AND kind='mail_new'")
        .bind(OWNER).fetch_all(&pool).await.unwrap();
    assert_eq!(
        notices_after, notices,
        "already-read mail must not emit a new-mail notice"
    );
    provider.abort();
}
