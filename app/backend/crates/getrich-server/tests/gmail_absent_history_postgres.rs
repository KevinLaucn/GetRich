// Gmail History can announce a message whose current resource does not exist.
// Real worker + loopback Gmail + isolated PostgreSQL; only the absence proof
// may close the repair, never the initial get(404).
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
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
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use uuid::Uuid;

const MAIL: &str = "absent-history@example.test";
const CLIENT: &str = "absent-history-fixture";

#[derive(Default)]
struct Mock {
    mode: AtomicUsize,
    list_calls: AtomicUsize,
    first_page_calls: AtomicUsize,
    slow_calls: AtomicUsize,
    profile_calls: AtomicUsize,
}
#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via run-rust-postgres.sh"]
async fn gmail_history_404_requires_complete_stable_listing_to_close_unstored_repairs() {
    let pool = PgPool::connect(&std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").unwrap())
        .await
        .unwrap();
    let owner = PgPool::connect(&std::env::var("GETRICH_INTEGRATIONS_E2E_OWNER_DB_URL").unwrap())
        .await
        .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws, acct) = store
        .upsert_account_with_tokens(
            CLIENT,
            &format!("gmail:{MAIL}"),
            MAIL,
            Some("absent-history-sub"),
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
    // Existing rows are never eligible for automatic phantom-reference closure.
    store
        .upsert_archived_message(
            ws,
            acct,
            &json!({
                "id":"stored","thread_id":"thread-stored","date":1700000000,
                "gmail_history_id":"100","direction":"inbound","label_ids":["INBOX"],
                "subject":"fixture","body_text":"protected"
            }),
            Utc::now(),
        )
        .await
        .unwrap();

    let mock = Arc::new(Mock::default());
    let router=Router::new()
        .route("/gmail/v1/users/me/history",get(|Query(q):Query<HashMap<String,String>>|async move{
            if q.get("startHistoryId").map(String::as_str)==Some("100"){
                Json(json!({"historyId":"110","history":[{"id":"105",
                    "messages":[{"id":"phantom"},{"id":"still-listed"},{"id":"stored"},{"id":"late"}],
                    "messagesAdded":[{"message":{"id":"phantom"}}]
                }]}))
            } else { Json(json!({"historyId":"110","history":[]})) }
        }))
        .route("/gmail/v1/users/me/profile",get(|State(m):State<Arc<Mock>>|async move{
            let n=m.profile_calls.fetch_add(1,Ordering::SeqCst);
            let id=if m.mode.load(Ordering::SeqCst)==2 && n%2==1 {"111"} else {"110"};
            Json(json!({"emailAddress":MAIL,"historyId":id,"messagesTotal":2}))
        }))
        .route("/gmail/v1/users/me/messages",get(|State(m):State<Arc<Mock>>,Query(q):Query<HashMap<String,String>>|async move{
            assert_eq!(q.get("includeSpamTrash").map(String::as_str),Some("true"));
            m.list_calls.fetch_add(1,Ordering::SeqCst);
            let mode=m.mode.load(Ordering::SeqCst);
            if let Some(token)=q.get("pageToken"){
                let page=token.strip_prefix("page-").unwrap().parse::<usize>().unwrap();
                if mode==1 {
                    (StatusCode::SERVICE_UNAVAILABLE,Json(json!({"error":{"message":"page unavailable"}})))
                } else if matches!(mode,3|5) && page<17 {
                    (StatusCode::OK,Json(json!({"messages":[{"id":format!("filler-{page}")}],"nextPageToken":format!("page-{}",page+1)})))
                } else { (StatusCode::OK,Json(json!({"messages":[{"id":"still-listed"}]}))) }
            } else {
                m.first_page_calls.fetch_add(1,Ordering::SeqCst);
                (StatusCode::OK,Json(json!({"messages":[{"id":"stored"}],"nextPageToken":"page-2"})))
            }
        }))
        .route("/gmail/v1/users/me/messages/{id}",get(|State(m):State<Arc<Mock>>,Path(id):Path<String>,Query(q):Query<HashMap<String,String>>|async move {
            if id=="phantom" && m.mode.load(Ordering::SeqCst)==5 && q.get("format").map(String::as_str)==Some("minimal") {
                m.slow_calls.fetch_add(1,Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            }
            if id=="late" && (q.get("format").map(String::as_str)==Some("minimal") || m.mode.load(Ordering::SeqCst)==4) {
                return (StatusCode::OK,Json(json!({"id":id,"threadId":"thread-late","historyId":"110",
                    "labelIds":["INBOX"],"internalDate":"1700000000000",
                    "payload":{"mimeType":"text/plain","headers":[{"name":"From","value":"sender@example.test"}],"body":{"data":"dGVzdA"}}})));
            }
            (StatusCode::NOT_FOUND,Json(json!({"error":{"message":"Requested entity was not found.","errors":[{"reason":"notFound"}]}})))
        }))
        .with_state(mock.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let saved = SavedGmailSettings {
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
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();
    let engine = GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new());
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let state = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(state.history_id, Some(110));
    assert_eq!(state.unresolved_bad_messages, 4);
    assert_eq!(
        mock.list_calls.load(Ordering::SeqCst),
        0,
        "initial 404 is not sufficient proof"
    );
    // Age the fixture's real repair records instead of sleeping for hours.
    sqlx::query("UPDATE facai.gmail_bad_messages SET attempts=14,first_failed_at=clock_timestamp()-interval '2 hours',last_failed_at=clock_timestamp()-interval '2 hours' WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).execute(&owner).await.unwrap();

    // Page two fails: page one's checkpoint survives, but nothing closes.
    mock.mode.store(1, Ordering::SeqCst);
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
            .unresolved_bad_messages,
        4
    );
    let checkpoint:serde_json::Value=sqlx::query_scalar("SELECT repair_absence_scan FROM facai.gmail_mailbox_sync WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).fetch_one(&owner).await.unwrap();
    assert_eq!(checkpoint["page_token"], "page-2");
    assert_eq!(checkpoint["complete"], false);
    assert_eq!(mock.first_page_calls.load(Ordering::SeqCst), 1);

    // Neither a lost lease nor an active lease with incomplete proof may
    // resolve even an actually nonexistent message.
    let guard_lease = Uuid::new_v4();
    let generation = store
        .read_credentials(ws, acct)
        .await
        .unwrap()
        .unwrap()
        .auth_generation;
    assert_eq!(
        store
            .finish_absence_repair(
                ws,
                acct,
                guard_lease,
                generation,
                110,
                &["phantom".into()],
                &["phantom".into()]
            )
            .await
            .unwrap(),
        -1
    );
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, guard_lease, 180)
            .await
            .unwrap()
    );
    assert_eq!(
        store
            .finish_absence_repair(
                ws,
                acct,
                guard_lease,
                generation,
                110,
                &["phantom".into()],
                &["phantom".into()]
            )
            .await
            .unwrap(),
        -1
    );
    store
        .release_sync_lease(ws, acct, guard_lease)
        .await
        .unwrap();

    // Restart the engine, finish the page, but advance the profile in the
    // middle of the proof. The checkpoint must not be used to close anything.
    let engine = GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new());
    mock.profile_calls.store(0, Ordering::SeqCst);
    mock.mode.store(2, Ordering::SeqCst);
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
            .unresolved_bad_messages,
        4
    );
    assert_eq!(
        mock.first_page_calls.load(Ordering::SeqCst),
        1,
        "resume must not restart the listing"
    );
    let empty:bool=sqlx::query_scalar("SELECT repair_absence_scan IS NULL FROM facai.gmail_mailbox_sync WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).fetch_one(&owner).await.unwrap();
    assert!(empty, "changed History discards stale proof");

    // Advance the isolated retry clock; seventeen pages must yield rather
    // than scan during the live lane. The candidate on the very last page
    // must never be treated as missing.
    sqlx::query("UPDATE facai.gmail_mailbox_sync SET repair_absence_next_at=NULL WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).execute(&owner).await.unwrap();
    mock.mode.store(3, Ordering::SeqCst);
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
            .unresolved_bad_messages,
        4
    );
    let checkpoint:serde_json::Value=sqlx::query_scalar("SELECT repair_absence_scan FROM facai.gmail_mailbox_sync WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).fetch_one(&owner).await.unwrap();
    assert_eq!(checkpoint["complete"], false);
    assert!(checkpoint["pages"].as_u64().unwrap() <= 16);
    let engine = GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new());
    // The final get can stall independently of pagination. A 30-second
    // provider response must yield the mailbox before 20 seconds, with
    // complete-list and partial final verification evidence still durable.
    mock.mode.store(5, Ordering::SeqCst);
    for _ in 0..4 {
        tokio::time::timeout(
            std::time::Duration::from_secs(20),
            engine.sync_account(&saved, Some(&origin), &account),
        )
        .await
        .expect("optional proof must not hold the mailbox indefinitely")
        .unwrap();
        if mock.slow_calls.load(Ordering::SeqCst) > 0 {
            break;
        }
    }
    assert_eq!(
        mock.slow_calls.load(Ordering::SeqCst),
        1,
        "must exercise a genuinely stalled individual confirmation"
    );
    let checkpoint:serde_json::Value=sqlx::query_scalar("SELECT repair_absence_scan FROM facai.gmail_mailbox_sync WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).fetch_one(&owner).await.unwrap();
    assert_eq!(checkpoint["complete"], true);
    assert_eq!(
        store
            .get_sync_state(ws, acct)
            .await
            .unwrap()
            .unwrap()
            .unresolved_bad_messages,
        4
    );
    let completed_pages = mock.list_calls.load(Ordering::SeqCst);
    mock.mode.store(3, Ordering::SeqCst);
    let engine = GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new());
    for _ in 0..4 {
        engine
            .sync_account(&saved, Some(&origin), &account)
            .await
            .unwrap();
        if store
            .get_sync_state(ws, acct)
            .await
            .unwrap()
            .unwrap()
            .unresolved_bad_messages
            == 3
        {
            break;
        }
    }
    let state = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(
        state.unresolved_bad_messages, 3,
        "only the independently absent, never-stored ID may settle"
    );
    assert_eq!(
        mock.list_calls.load(Ordering::SeqCst),
        completed_pages,
        "retry of final verification must not re-enumerate the mailbox"
    );
    assert_eq!(state.history_id, Some(110));
    let pending:Vec<String>=sqlx::query_scalar("SELECT external_message_id FROM facai.gmail_bad_messages WHERE workspace_id=$1 AND account_id=$2 AND resolved_at IS NULL ORDER BY external_message_id")
        .bind(ws).bind(acct).fetch_all(&owner).await.unwrap();
    assert_eq!(pending, vec!["late", "still-listed", "stored"]);
    let confirmed:Option<String>=sqlx::query_scalar("SELECT last_absence_confirmed_history_id::text FROM facai.gmail_bad_messages WHERE workspace_id=$1 AND account_id=$2 AND external_message_id='phantom' AND resolved_at IS NOT NULL")
        .bind(ws).bind(acct).fetch_one(&owner).await.unwrap();
    assert_eq!(confirmed.as_deref(), Some("110"));
    let exists:bool=sqlx::query_scalar("SELECT message_exists AND deleted_at IS NULL FROM facai.gmail_message_sync_snapshot($1,$2,'stored')")
        .bind(ws).bind(acct).fetch_one(&pool).await.unwrap();
    assert!(exists, "must never delete a stored row");
    assert_eq!(
        mock.first_page_calls.load(Ordering::SeqCst),
        2,
        "each proof starts at page one only once"
    );
    let pages = mock.list_calls.load(Ordering::SeqCst);
    // Later the lagging resource becomes readable; ordinary repair still
    // hydrates it, without starting a new absence scan or replaying History.
    sqlx::query("UPDATE facai.gmail_bad_messages SET last_failed_at=clock_timestamp()-interval '2 hours' WHERE workspace_id=$1 AND account_id=$2 AND external_message_id='late'")
        .bind(ws).bind(acct).execute(&owner).await.unwrap();
    mock.mode.store(4, Ordering::SeqCst);
    engine
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let exists:bool=sqlx::query_scalar("SELECT message_exists AND deleted_at IS NULL FROM facai.gmail_message_sync_snapshot($1,$2,'late')")
        .bind(ws).bind(acct).fetch_one(&pool).await.unwrap();
    assert!(
        exists,
        "a previously 404 resource remains eligible for normal hydration"
    );
    assert_eq!(
        store
            .get_sync_state(ws, acct)
            .await
            .unwrap()
            .unwrap()
            .unresolved_bad_messages,
        2
    );
    assert_eq!(
        mock.list_calls.load(Ordering::SeqCst),
        pages,
        "successful proof obeys mailbox cooldown"
    );
    provider.abort();
}
