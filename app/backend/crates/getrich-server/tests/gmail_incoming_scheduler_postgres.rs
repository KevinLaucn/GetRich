type LabelRequestLog = std::sync::Arc<tokio::sync::Mutex<Vec<(String, String)>>>;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::get,
};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore};
use getrich_db::tasks::TaskStore;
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
        &std::env::var("GETRICH_GMAIL_SYNC_SUPERVISOR_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws_a, acct_a) = bind(&store, A, "incoming-sub-a", "slow-token").await;
    let (ws_b, acct_b) = bind(&store, B, "incoming-sub-b", "fast-token").await;
    let node = Uuid::new_v4();
    let rule = TaskStore::new(pool.clone())
        .save_routine(
            OWNER.strip_prefix("local-preview:").unwrap(),
            serde_json::from_value(json!({
                "name": "Follow up on inbound mail",
                "publish": true,
                "definition": {
                    "schemaVersion": 1,
                    "trigger": {
                        "kind": "mail",
                        "sourceAccountId": store.mail_notification_account_id(&format!("gmail:{B}"))
                    },
                    "first": node,
                    "nodes": [{"id": node, "kind": "task", "title": "Follow up {{subject}}"}]
                }
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    // A simultaneous list scan can archive a message before messagesAdded arrives.
    store
        .upsert_archived_message(
            ws_b,
            acct_b,
            &json!({
                "id":"incoming-replay", "thread_id":"thread-incoming-replay",
                "date": chrono::Utc::now().timestamp(), "gmail_history_id":"100",
                "direction":"inbound", "label_ids":["INBOX"], "subject":"incoming-replay",
                "body_text":"test"
            }),
            chrono::Utc::now(),
        )
        .await
        .unwrap();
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
                    "messagesAdded":(["incoming-live","incoming-read","incoming-repair","incoming-old","incoming-self","incoming-draft","incoming-replay","incoming-dsn"].into_iter().map(|id|json!({"message":{"id":id,"threadId":format!("thread-{id}")}})).collect::<Vec<_>>()),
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
                "incoming-self"=>(vec!["INBOX","SENT"],B,chrono::Utc::now().timestamp_millis()),
                "incoming-draft"=>(vec!["INBOX","DRAFT","UNREAD"],"sender@example.test",chrono::Utc::now().timestamp_millis()),
                "incoming-read"|"incoming-replay"|"incoming-dsn"=>(vec!["INBOX"],"sender@example.test",chrono::Utc::now().timestamp_millis()),
                _=>(vec!["INBOX","UNREAD"],"sender@example.test",chrono::Utc::now().timestamp_millis()),
            };
            let mime=if id=="incoming-dsn" {"message/delivery-status"} else {"text/plain"};
            (StatusCode::OK,Json(json!({
                "id":id,"threadId":format!("thread-{id}"),"historyId":"105","labelIds":labels,"internalDate":ms.to_string(),
                "snippet":"询".repeat(300),"payload":{"mimeType":mime,"headers":[{"name":"From","value":from},{"name":"To","value":B},{"name":"Subject","value":id}],"body":{"data":"dGVzdA"}}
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
    // This worker scans the entire database, not just the accounts used by
    // this test. Parallel fixtures must never be fetched from its mock origin.
    let mut active_ids: Vec<_> = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .filter(|account| account.auth_status == "active")
        .map(|account| account.account_id)
        .collect();
    active_ids.sort_unstable();
    let mut expected_ids = vec![acct_a, acct_b, new_c];
    expected_ids.sort_unstable();
    assert_eq!(
        active_ids, expected_ids,
        "supervisor fixture must be exclusive"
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
    let arrivals: Vec<serde_json::Value> = sqlx::query_scalar(
        "SELECT input FROM facai.routine_inbox
          WHERE rule_id=$1 AND revision=$2 AND source='mail'
          ORDER BY input->>'subject'",
    )
    .bind(rule.id)
    .bind(rule.revision)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(arrivals.len(), 2);
    assert_eq!(arrivals[0]["subject"], "incoming-live");
    assert_eq!(arrivals[1]["subject"], "incoming-read");
    for event in arrivals {
        assert_eq!(
            event["sourceAccountId"],
            store.mail_notification_account_id(&format!("gmail:{B}"))
        );
        assert_eq!(event["senderEmail"], "sender@example.test");
        assert_eq!(event["text"], "询".repeat(240));
    }
    // Consume the same durable events with the Tasks worker. No notification
    // delivery or real mailbox credentials are needed to produce either link.
    let sessions = getrich_server::auth::AccountSessionStore::new(
        Some(format!("{}:{}", "a".repeat(32), "b".repeat(64))),
        Some(OWNER.strip_prefix("local-preview:").unwrap().into()),
        true,
        4180,
    );
    getrich_server::routines::tick(&TaskStore::new(pool.clone()), &sessions, |_| async {
        panic!("unexpected external action")
    })
    .await
    .unwrap();
    let linked: Vec<(String, String)> = sqlx::query_as(
        "SELECT t.title,l.source_account_ref
        FROM facai.routine_runs r JOIN facai.routine_step_runs s ON s.run_id=r.id
        JOIN facai.tasks t ON t.id=s.task_id JOIN facai.task_links l ON l.task_id=t.id
        WHERE r.rule_id=$1 AND r.source='mail' AND r.status='succeeded' AND r.context='{}'
          AND l.entity_type='mail_thread' AND l.entity_ref=r.source_target->>'threadId'
        ORDER BY t.title",
    )
    .bind(rule.id)
    .fetch_all(&pool)
    .await
    .unwrap();
    let account_ref = store.mail_notification_account_id(&format!("gmail:{B}"));
    assert_eq!(
        linked,
        vec![
            ("Follow up incoming-live".into(), account_ref.clone()),
            ("Follow up incoming-read".into(), account_ref)
        ]
    );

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

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_bootstrap_live_lane_resumes_without_advancing_full_checkpoint() {
    use axum::extract::Query;
    use getrich_server::gmail_sync::SyncAttemptOutcome;
    use std::collections::HashMap;

    const EMAIL: &str = "bootstrap-live-fixture@example.test";
    const NOTICE_OWNER: &str = "local-preview:bootstrap-live-fixture@example.test";
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws, acct) = bind(
        &store,
        EMAIL,
        "bootstrap-live-fixture-sub",
        "bootstrap-live-token",
    )
    .await;
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();
    let generation = store
        .resolve_account_identity(&account.grant_id)
        .await
        .unwrap()
        .unwrap()
        .5;
    assert!(
        !store
            .request_manual_resync(ws, acct, generation + 1)
            .await
            .unwrap()
    );
    assert!(
        store
            .request_manual_resync(ws, acct, generation)
            .await
            .unwrap()
    );

    let router = Router::new()
        .route("/gmail/v1/users/me/profile",get(|| async { Json(json!({"emailAddress":EMAIL,"historyId":"110"})) }))
        .route("/gmail/v1/users/me/messages",get(|Query(q): Query<HashMap<String,String>>| async move {
            match q.get("pageToken").map(String::as_str) {
                None => Json(json!({"messages":[{"id":"bootstrap-live-overlap","threadId":"thread-overlap"}],"nextPageToken":"old-p2"})),
                Some("old-p2") => Json(json!({"messages":[{"id":"bootstrap-old-2","threadId":"thread-old-2"}],"nextPageToken":"old-p3"})),
                Some("old-p3") => Json(json!({"messages":[{"id":"bootstrap-live-new","threadId":"thread-new"}]})),
                _ => panic!("unexpected list cursor"),
            }
        }))
        .route("/gmail/v1/users/me/history",get(|Query(q): Query<HashMap<String,String>>| async move {
            match (q.get("startHistoryId").map(String::as_str),q.get("pageToken").map(String::as_str)) {
                (Some("110"),None) => Json(json!({"historyId":"112","nextPageToken":"live-next","history":
                    [{"id":"111","messagesAdded":[{"message":{"id":"bootstrap-live-overlap","threadId":"thread-overlap"}}]}]})),
                (Some("110"),Some("live-next")) => Json(json!({"historyId":"112","history":
                    [{"id":"112","messagesAdded":[{"message":{"id":"bootstrap-live-new","threadId":"thread-new"}}]}]})),
                (Some("112"),None) => Json(json!({"historyId":"112","history":[]})),
                _ => panic!("unexpected live history cursor"),
            }
        }))
        .route("/gmail/v1/users/me/messages/{id}",get(|Path(id):Path<String>| async move {
            let when = if id=="bootstrap-old-2" {1700000000000} else {chrono::Utc::now().timestamp_millis()-2000};
            Json(json!({"id":id,"threadId":format!("thread-{id}"),"historyId":"112",
                "labelIds":["INBOX","UNREAD"],"internalDate":when.to_string(),
                "snippet":"fixture","payload":{"mimeType":"text/plain","headers":[
                    {"name":"From","value":"sender@example.test"},
                    {"name":"To","value":EMAIL},{"name":"Subject","value":id}],
                    "body":{"data":"dGVzdA"}}}))
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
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
    let fresh_engine = || {
        GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new())
            .with_notification_context("local-preview", NOTICE_OWNER)
    };

    assert!(matches!(
        fresh_engine()
            .sync_account_outcome(&saved, Some(&origin), &account)
            .await
            .unwrap(),
        SyncAttemptOutcome::SliceYielded
    ));
    let st = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(
        st.history_id,
        Some(100),
        "manual rebuild must preserve previous coverage"
    );
    assert_eq!(st.baseline_history_id, Some(110));
    assert!(!st.manual_resync_requested);
    assert_eq!(st.bootstrap_page_token.as_deref(), Some("old-p2"));
    let titles = || {
        sqlx::query_scalar::<_,String>("SELECT title_label FROM facai.notification_events WHERE recipient_subject=$1 AND kind='mail_new' ORDER BY title_label")
        .bind(NOTICE_OWNER).fetch_all(&pool)
    };
    assert!(
        titles().await.unwrap().is_empty(),
        "historical list is not notification evidence"
    );

    // New engine = restart after partial scan. Live History runs before page 2
    // and overlap still notifies exactly once from real messagesAdded evidence.
    assert!(matches!(
        fresh_engine()
            .sync_account_outcome(&saved, Some(&origin), &account)
            .await
            .unwrap(),
        SyncAttemptOutcome::SliceYielded
    ));
    let st = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(st.history_id, Some(100));
    assert_eq!(st.bootstrap_live_history_id, None);
    assert_eq!(st.bootstrap_live_page_token.as_deref(), Some("live-next"));
    assert_eq!(st.bootstrap_page_token.as_deref(), Some("old-p3"));
    assert_eq!(titles().await.unwrap(), vec!["bootstrap-live-overlap"]);

    assert!(matches!(
        fresh_engine()
            .sync_account_outcome(&saved, Some(&origin), &account)
            .await
            .unwrap(),
        SyncAttemptOutcome::Completed
    ));
    let st = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(st.history_id, Some(112));
    assert_eq!(st.baseline_history_id, None);
    assert_eq!(st.bootstrap_live_page_token, None);
    assert_eq!(st.bootstrap_live_history_id, None);
    assert_eq!(
        titles().await.unwrap(),
        vec!["bootstrap-live-new", "bootstrap-live-overlap"]
    );
    for id in [
        "bootstrap-live-overlap",
        "bootstrap-old-2",
        "bootstrap-live-new",
    ] {
        let present:bool=sqlx::query_scalar("SELECT message_exists AND deleted_at IS NULL FROM facai.gmail_message_sync_snapshot($1,$2,$3)")
            .bind(ws).bind(acct).bind(id).fetch_one(&pool).await.unwrap();
        assert!(present, "missing {id}");
    }
    provider.abort();
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_label_only_history_uses_authoritative_minimal_or_full_fallback() {
    use axum::extract::Query;
    use std::collections::HashMap;
    const EMAIL: &str = "minimal-label-fixture@example.test";
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws, acct) = bind(&store, EMAIL, "minimal-label-sub", "minimal-label-token").await;
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();
    for id in ["label-known", "label-missing-field"] {
        store
            .upsert_archived_message(
                ws,
                acct,
                &json!({
                    "id":id,"thread_id":format!("thread-{id}"),"date":1700000000,
                    "direction":"inbound","label_ids":["INBOX","UNREAD"],"unread":true,
                    "gmail_history_id":"100","body_text":"kept original body","subject":id,
                    "from":[{"email":"sender@example.test"}],"to":[{"email":EMAIL}]
                }),
                chrono::Utc::now() - chrono::Duration::seconds(1),
            )
            .await
            .unwrap();
    }
    let seen = Arc::new(tokio::sync::Mutex::new(Vec::<(String, String)>::new()));
    let router=Router::new()
        .route("/gmail/v1/users/me/history",get(|| async {
            Json(json!({"historyId":"105","history":[{"id":"105","labelsRemoved":[
                {"message":{"id":"label-known","threadId":"thread-label-known"},"labelIds":["UNREAD"]},
                {"message":{"id":"label-missing-field","threadId":"thread-label-missing-field"},"labelIds":["UNREAD"]},
                {"message":{"id":"label-unknown","threadId":"thread-label-unknown"},"labelIds":["UNREAD"]}
            ]}]}))
        }))
        .route("/gmail/v1/users/me/messages/{id}",get(|State(seen):State<LabelRequestLog>,Path(id):Path<String>,Query(q):Query<HashMap<String,String>>| async move {
            let format=q.get("format").cloned().unwrap_or_default();
            seen.lock().await.push((id.clone(),format.clone()));
            if format=="minimal" || format=="metadata" {
                if id=="label-known" {
                    // The current provider labels include STARRED, which the
                    // History delta did not mention. Snapshot wins over delta.
                    return Json(json!({"id":id,"historyId":"105","labelIds":["INBOX","STARRED"]}));
                }
                // Missing labelIds must NOT be interpreted as an empty set.
                return Json(json!({"id":id,"historyId":"105"}));
            }
            Json(json!({"id":id,"threadId":format!("thread-{id}"),"historyId":"105",
                "labelIds":["INBOX"],"internalDate":"1700000000000",
                "payload":{"mimeType":"text/plain","headers":[{"name":"From","value":"sender@example.test"},
                {"name":"To","value":EMAIL},{"name":"Subject","value":id}],"body":{"data":"dGVzdA"}}}))
        })).with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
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
    GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new())
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let mut got = seen.lock().await.clone();
    got.sort();
    assert_eq!(
        got,
        vec![
            (String::from("label-known"), String::from("minimal")),
            ("label-missing-field".into(), "full".into()),
            ("label-missing-field".into(), "metadata".into()),
            ("label-missing-field".into(), "minimal".into()),
            ("label-unknown".into(), "full".into()),
        ],
        "known complete rows should avoid full MIME fetch, unknown/missing use full"
    );
    let labels: Vec<String> = sqlx::query_scalar(
        "SELECT gmail_label_ids FROM facai.gmail_message_sync_snapshot($1,$2,'label-known')",
    )
    .bind(ws)
    .bind(acct)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(labels, vec!["INBOX", "STARRED"]);
    assert_eq!(
        store
            .get_sync_state(ws, acct)
            .await
            .unwrap()
            .unwrap()
            .history_id,
        Some(105)
    );
    provider.abort();
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_large_single_history_record_resume_keeps_authoritative_cursor() {
    use getrich_server::gmail_sync::SyncAttemptOutcome;
    const EMAIL: &str = "history-slice-fixture@example.test";
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws, acct) = bind(&store, EMAIL, "history-slice-sub", "history-slice-token").await;
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let app=Router::new()
        .route("/gmail/v1/users/me/history",get(||async{
            let items=(0..27).map(|i|json!({"message":{"id":format!("slice-{i:02}"),"threadId":format!("slice-thread-{i:02}")}})).collect::<Vec<_>>();
            Json(json!({"historyId":"105","history":[{"id":"105","messagesAdded":items}]}))
        }))
        .route("/gmail/v1/users/me/messages/{id}",get(|State(c):State<Arc<AtomicUsize>>,Path(id):Path<String>|async move{
            c.fetch_add(1,Ordering::SeqCst);
            Json(json!({"id":id,"threadId":format!("th-{id}"),"historyId":"105","labelIds":["INBOX"],
                "internalDate":"1700000000000","payload":{"mimeType":"text/plain","headers":[{"name":"From","value":"sender@example.test"},{"name":"To","value":EMAIL}],"body":{"data":"dGVzdA"}}}))
        })).with_state(calls.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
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
    let fresh =
        || GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new());
    assert!(matches!(
        fresh()
            .sync_account_outcome(&saved, Some(&origin), &account)
            .await
            .unwrap(),
        SyncAttemptOutcome::SliceYielded
    ));
    let partial = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(partial.history_id, Some(100));
    assert!(partial.history_work_digest.is_some());
    assert!(partial.history_work_after_id.is_some());
    let fetched = calls.load(Ordering::SeqCst);
    assert!((1..=25).contains(&fetched));
    // Reconstruct the engine to prove the cursor is persistent, not process-local.
    for _ in 0..27 {
        if matches!(
            fresh()
                .sync_account_outcome(&saved, Some(&origin), &account)
                .await
                .unwrap(),
            SyncAttemptOutcome::Completed
        ) {
            break;
        }
    }
    let final_state = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(final_state.history_id, Some(105));
    assert_eq!(final_state.history_work_digest, None);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        27,
        "unchanged provider page must not re-fetch its durable prefix"
    );
    provider.abort();
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_absence_repair_yields_and_retains_uncertain_resource() {
    use getrich_server::gmail_sync::SyncAttemptOutcome;
    const EMAIL: &str = "absence-slice-fixture@example.test";
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws, acct) = bind(&store, EMAIL, "absence-slice-sub", "absence-slice-token").await;
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();
    for i in 0..27 {
        let id = format!("absent-{i:02}");
        store.upsert_archived_message(ws,acct,&json!({"id":id,"thread_id":format!("th-{id}"),"date":1700000000,"gmail_history_id":"50","direction":"inbound","label_ids":["INBOX"],"subject":"fixture","body_text":"fixture"}),chrono::Utc::now()-chrono::Duration::hours(1)).await.unwrap();
    }
    let generation = store
        .resolve_account_identity(&account.grant_id)
        .await
        .unwrap()
        .unwrap()
        .5;
    assert!(
        store
            .request_manual_resync(ws, acct, generation)
            .await
            .unwrap()
    );
    let app = Router::new()
        .route(
            "/gmail/v1/users/me/profile",
            get(|| async { Json(json!({"emailAddress":EMAIL,"historyId":"110"})) }),
        )
        .route(
            "/gmail/v1/users/me/messages",
            get(|| async { Json(json!({"messages":[]})) }),
        )
        .route(
            "/gmail/v1/users/me/history",
            get(|| async { Json(json!({"historyId":"110","history":[]})) }),
        )
        .route(
            "/gmail/v1/users/me/messages/{id}",
            get(|Path(id): Path<String>| async move {
                if id == "absent-00" {
                    (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(json!({"error":{"message":"temporary fixture"}})),
                    )
                } else {
                    (
                        StatusCode::NOT_FOUND,
                        Json(json!({"error":{"message":"missing fixture"}})),
                    )
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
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
    let fresh =
        || GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new());
    let first_outcome = fresh()
        .sync_account_outcome(&saved, Some(&origin), &account)
        .await
        .unwrap();
    assert!(
        matches!(first_outcome, SyncAttemptOutcome::SliceYielded),
        "expected first absence slice to yield, got {first_outcome:?}"
    );
    let partial = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(partial.history_id, Some(100));
    assert!(partial.bootstrap_absence_after_id.is_some());
    assert!(!partial.bootstrap_absence_complete);
    for _ in 0..27 {
        if matches!(
            fresh()
                .sync_account_outcome(&saved, Some(&origin), &account)
                .await
                .unwrap(),
            SyncAttemptOutcome::Completed
        ) {
            break;
        }
    }
    let final_state = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(final_state.history_id, Some(110));
    assert_eq!(final_state.sync_status, "repair_needed");
    assert_eq!(final_state.unresolved_bad_messages, 1);
    for i in 0..27 {
        let deleted: bool = sqlx::query_scalar(
            "SELECT deleted_at IS NOT NULL FROM facai.gmail_message_sync_snapshot($1,$2,$3)",
        )
        .bind(ws)
        .bind(acct)
        .bind(format!("absent-{i:02}"))
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            deleted,
            i != 0,
            "only list absence corroborated by successful 404 may tombstone"
        );
    }
    provider.abort();
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_repair_retains_required_version_and_normalizes_nul_before_archive() {
    const EMAIL: &str = "content-repair-fixture@example.test";
    const OWNER: &str = "local-preview:content-repair-fixture@example.test";
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws, acct) = bind(&store, EMAIL, "content-repair-sub", "content-repair-token").await;
    let account = store
        .list_accounts()
        .await
        .unwrap()
        .into_iter()
        .find(|a| a.account_id == acct)
        .unwrap();
    let recovered = Arc::new(AtomicBool::new(false));
    let app=Router::new()
      .route("/gmail/v1/users/me/history",get(|State(ready):State<Arc<AtomicBool>>|async move {
          if ready.load(Ordering::SeqCst) {return Json(json!({"historyId":"105","history":[]}));}
          Json(json!({"historyId":"105","history":[{"id":"105","messagesAdded":[
              {"message":{"id":"repair-stale","threadId":"th-repair-stale"}},
              {"message":{"id":"repair-invalid-label","threadId":"th-invalid"}},
              {"message":{"id":"repair-nul-text","threadId":"th-nul"}}
          ]}]}))
      }))
      .route("/gmail/v1/users/me/messages/{id}",get(|State(ready):State<Arc<AtomicBool>>,Path(id):Path<String>|async move{
          let ready=ready.load(Ordering::SeqCst);
          let history=if id=="repair-stale" && !ready {"104"} else {"105"};
          let labels=if id=="repair-invalid-label" && !ready {vec!["INBOX","UNREAD","invalid\0label"]} else {vec!["INBOX","UNREAD"]};
          let title=if id=="repair-nul-text" {"NUL\0title".to_string()} else {id.clone()};
          Json(json!({"id":id,"threadId":format!("th-{id}"),"historyId":history,"labelIds":labels,
            "internalDate":(chrono::Utc::now().timestamp_millis()-1000).to_string(),
            "snippet":"NUL\0snippet","payload":{"mimeType":"text/plain","headers":[
              {"name":"From","value":"Test\0 Sender <sender@example.test>"},
              {"name":"To","value":EMAIL},{"name":"Subject","value":title},
              {"name":"References","value":"<bad\0reference>"}],"body":{"data":"dABlc3Q"}}}))
      })).with_state(recovered.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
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
    let fresh = || {
        GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new())
            .with_notification_context("local-preview", OWNER)
    };
    fresh()
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let st = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(
        st.history_id,
        Some(105),
        "checkpoint backed by two durable repairs"
    );
    assert_eq!(st.unresolved_bad_messages, 2);
    let rows = store
        .list_unresolved_bad_messages(ws, acct, 10)
        .await
        .unwrap();
    assert!(
        rows.iter()
            .any(|(id, notify, required)| id == "repair-stale"
                && *notify
                && *required == Some(105))
    );
    assert!(
        rows.iter()
            .any(|(id, notify, required)| id == "repair-invalid-label"
                && *notify
                && *required == Some(105))
    );
    let batch: serde_json::Value = sqlx::query_scalar(
        "SELECT facai.list_desktop_mail_sync_batch($1,$2,$3,NULL,NULL,NULL,NULL,25)",
    )
    .bind(CLIENT)
    .bind("google")
    .bind(&account.grant_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let item = batch["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["providerMessageId"] == "repair-nul-text")
        .unwrap();
    assert_eq!(item["subject"], "NUL\u{fffd}title");
    assert_eq!(item["body"], "t\u{fffd}est");
    recovered.store(true, Ordering::SeqCst);
    fresh()
        .sync_account(&saved, Some(&origin), &account)
        .await
        .unwrap();
    let st = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(st.unresolved_bad_messages, 0);
    assert_eq!(st.sync_status, "idle");
    let notices:i64=sqlx::query_scalar("SELECT count(*) FROM facai.notification_events WHERE recipient_subject=$1 AND kind='mail_new'")
        .bind(OWNER).fetch_one(&pool).await.unwrap();
    assert_eq!(notices, 3);
    provider.abort();
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_recovery_notices_dedupe_and_aggregate_only_proven_new_mail() {
    use axum::extract::Query;
    use std::collections::HashMap;
    const EMAIL: &str = "offline-recovery-fixture@example.test";
    const INITIAL: &str = "initial-history-notices-fixture@example.test";
    const OWNER: &str = "local-preview:offline-recovery-fixture@example.test";
    const INITIAL_OWNER: &str = "local-preview:initial-history-notices-fixture@example.test";
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let (ws, acct) = bind(
        &store,
        EMAIL,
        "offline-recovery-sub",
        "offline-recovery-token",
    )
    .await;
    let (ws_i, acct_i) = store
        .upsert_account_with_tokens(
            CLIENT,
            &format!("gmail:{INITIAL}"),
            INITIAL,
            Some("initial-history-sub"),
            None,
            &tokens("initial-token"),
        )
        .await
        .unwrap();
    let accounts = store.list_accounts().await.unwrap();
    let account = accounts.iter().find(|a| a.account_id == acct).unwrap();
    let initial = accounts.iter().find(|a| a.account_id == acct_i).unwrap();
    sqlx::query("UPDATE facai.gmail_mailbox_sync SET last_history_sync_at=clock_timestamp()-interval '2 hours' WHERE workspace_id=$1 AND account_id=$2")
      .bind(ws).bind(acct).execute(&pool).await.unwrap();
    let phase = Arc::new(AtomicUsize::new(0));
    let repair_fetches = Arc::new(AtomicUsize::new(0));
    let repair_probe = repair_fetches.clone();
    let app=Router::new()
      .route("/gmail/v1/users/me/profile",get(||async{Json(json!({"emailAddress":INITIAL,"historyId":"100"}))}))
      .route("/gmail/v1/users/me/messages",get(||async{Json(json!({"messages":[{"id":"initial-backfill","threadId":"th-initial"}]}))}))
      .route("/gmail/v1/users/me/history",get(|State(phase):State<Arc<AtomicUsize>>,headers:HeaderMap,Query(_q):Query<HashMap<String,String>>|async move{
          let token=headers.get("authorization").and_then(|v|v.to_str().ok()).unwrap_or("");
          if token=="Bearer initial-token" {
             return Json(json!({"historyId":"105","history":[{"id":"105","messagesAdded":[{"message":{"id":"initial-old-import","threadId":"th-import"}}]}]}));
          }
          let ids: Vec<String>=if phase.load(Ordering::SeqCst)==1 {
              vec!["offline-small-1".into(),"offline-small-2".into()]
          } else {
              (1..=20).map(|n|format!("offline-{n:02}")).chain(["offline-too-old".into(),"offline-fresh".into()]).collect()
          };
          let adds=ids.into_iter().map(|id|json!({"message":{"id":id,"threadId":format!("th-{id}")}})).collect::<Vec<_>>();
          Json(json!({"historyId":"105","history":[{"id":"105","messagesAdded":adds}]}))
      }))
      .route("/gmail/v1/users/me/messages/{id}",get(move |Path(id):Path<String>| {
          let probe=repair_probe.clone();
          async move {
          if id=="offline-20" && probe.fetch_add(1,Ordering::SeqCst)==0 {
              return (StatusCode::SERVICE_UNAVAILABLE,Json(json!({"error":{"message":"temporary recovery error"}})));
          }
          let age=if id=="offline-too-old" {180} else if id=="offline-fresh" {1} else {90};
          let date=chrono::Utc::now().timestamp_millis()-age*60_000;
          (StatusCode::OK, Json(json!({"id":id,"threadId":format!("th-{id}"),"historyId":"105","labelIds":["INBOX","UNREAD"],"internalDate":date.to_string(),
            "snippet":"private fixture","payload":{"mimeType":"text/plain","headers":[{"name":"From","value":"sender@example.test"},{"name":"To","value":EMAIL},{"name":"Subject","value":id}],"body":{"data":"dGVzdA"}}})))
      }})).with_state(phase.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let provider = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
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
    let fresh = |owner| {
        GmailSyncEngine::new(store.clone(), GmailClient::new(), GmailTokenManager::new())
            .with_notification_context("local-preview", owner)
    };
    fresh(OWNER)
        .sync_account(&saved, Some(&origin), account)
        .await
        .unwrap();
    let events:Vec<serde_json::Value>=sqlx::query_scalar("SELECT target_payload FROM facai.notification_events WHERE recipient_subject=$1 AND kind='mail_new'").bind(OWNER).fetch_all(&pool).await.unwrap();
    assert_eq!(
        events.len(),
        2,
        "one immediate fresh notice and one recovery summary"
    );
    assert!(
        events
            .iter()
            .any(|v| v["recoveredCount"] == 20 && v.get("senderEmail").is_none())
    );
    assert!(
        events
            .iter()
            .any(|v| v["threadId"].is_string() && v["senderEmail"] == "sender@example.test")
    );
    assert_eq!(
        repair_fetches.load(Ordering::SeqCst),
        2,
        "late mail must successfully repair before summary"
    );
    let private_copies:i64=sqlx::query_scalar("SELECT count(*) FROM facai.gmail_notice_receipts WHERE recipient_subject=$1 AND (sender_label IS NOT NULL OR sender_email IS NOT NULL OR title_label IS NOT NULL OR preview_snippet IS NOT NULL OR source_account_id IS NOT NULL)").bind(OWNER).fetch_one(&pool).await.unwrap();
    assert_eq!(private_copies, 0);

    // Simulate retained old cursor after event retention. A new process sees
    // the same History; the per-message receipts survive deleted event rows.
    sqlx::query("DELETE FROM facai.notification_events WHERE recipient_subject=$1")
        .bind(OWNER)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE facai.gmail_mailbox_sync SET history_id=100,last_history_sync_at=clock_timestamp()-interval '2 hours' WHERE workspace_id=$1 AND account_id=$2").bind(ws).bind(acct).execute(&pool).await.unwrap();
    fresh(OWNER)
        .sync_account(&saved, Some(&origin), account)
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.notification_events WHERE recipient_subject=$1",
    )
    .bind(OWNER)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        count, 0,
        "replay must not deliver already-queued normal or summary member twice"
    );
    // A small genuine recovery uses normal individual thread targets.
    phase.store(1, Ordering::SeqCst);
    sqlx::query("UPDATE facai.gmail_mailbox_sync SET history_id=100,last_history_sync_at=clock_timestamp()-interval '2 hours' WHERE workspace_id=$1 AND account_id=$2").bind(ws).bind(acct).execute(&pool).await.unwrap();
    fresh(OWNER)
        .sync_account(&saved, Some(&origin), account)
        .await
        .unwrap();
    let events: Vec<serde_json::Value> = sqlx::query_scalar(
        "SELECT target_payload FROM facai.notification_events WHERE recipient_subject=$1",
    )
    .bind(OWNER)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(events.len(), 2);
    assert!(
        events
            .iter()
            .all(|v| v["threadId"].is_string() && v.get("recoveredCount").is_none())
    );

    fresh(INITIAL_OWNER)
        .sync_account(&saved, Some(&origin), initial)
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.notification_events WHERE recipient_subject=$1",
    )
    .bind(INITIAL_OWNER)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        count, 0,
        "first full sync and old imported History must not notify"
    );
    assert_eq!(
        store
            .get_sync_state(ws_i, acct_i)
            .await
            .unwrap()
            .unwrap()
            .history_id,
        Some(105)
    );
    provider.abort();
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_pubsub_ingress_and_archive_fk_locks_do_not_deadlock() {
    let pool = PgPool::connect(
        &std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture"),
    )
    .await
    .unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let email = "pubsub-archive-lock@example.test";
    let (ws, acct) = bind(&store, email, "pubsub-archive-lock-sub", "fixture-token").await;
    let lease = Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, lease, 180)
            .await
            .unwrap()
    );
    let mut worker = pool.begin().await.unwrap();
    let worker_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *worker)
        .await
        .unwrap();
    // This is the actual first statement of upsert_archived_message_and_stage_notice_with_change.
    let revision: Option<i64> =
        sqlx::query_scalar("SELECT facai.gmail_lock_semantic_revision($1,$2,$3)")
            .bind(ws)
            .bind(acct)
            .bind(lease)
            .fetch_one(&mut *worker)
            .await
            .unwrap();
    assert!(revision.is_some());
    let mut ingress = pool.acquire().await.unwrap();
    let ingress_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *ingress)
        .await
        .unwrap();
    let push = tokio::spawn(async move {
        sqlx::query_scalar::<_,String>("SELECT facai.gmail_enqueue_pubsub_notification_scoped($1,105,'pubsub-archive-lock-notice',NULL,$2)")
            .bind(email).bind(CLIENT).fetch_one(&mut *ingress).await
    });
    // No timing guess: observe the real blocked query before taking the FK lock.
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let blocked: bool = sqlx::query_scalar("SELECT $1 = ANY(pg_blocking_pids($2))")
                .bind(worker_pid)
                .bind(ingress_pid)
                .fetch_one(&pool)
                .await
                .unwrap();
            if blocked {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("Pub/Sub must be blocked by the worker's real sync lease lock");
    let message = json!({"id":"pubsub-archive-lock-mail","thread_id":"pubsub-archive-lock-thread","date":1700000000,"gmail_history_id":"104","direction":"inbound","label_ids":["INBOX"],"subject":"fixture","body_text":"fixture","expected_lease_token":lease});
    // Actual notification candidate inserts mail_threads/mail_messages, whose FK requires
    // KEY SHARE on mail_accounts while the same transaction holds mailbox sync.
    let archived: Result<Option<(Uuid,Uuid,bool)>,sqlx::Error> = sqlx::query_as(
        "SELECT local_message_id,local_thread_id,first_persisted FROM facai.gmail_upsert_message_notification_candidate($1,$2,$3,$4)")
        .bind(ws).bind(acct).bind(message).bind(chrono::Utc::now()).fetch_optional(&mut *worker).await;
    if archived.is_ok() {
        worker.commit().await.unwrap();
    } else {
        worker.rollback().await.unwrap();
    }
    let pushed = tokio::time::timeout(Duration::from_secs(8), push)
        .await
        .expect("Pub/Sub completes after archive commit")
        .unwrap();
    assert!(
        archived.is_ok() && pushed.is_ok(),
        "real archive/push lock collision: archive={archived:?}, push={pushed:?}"
    );
    assert!(archived.unwrap().expect("notice candidate persisted").2);
    assert_eq!(pushed.unwrap(), "inserted");
    assert_eq!(
        store
            .enqueue_pubsub_notification_scoped(
                email,
                105,
                "pubsub-archive-lock-notice",
                None,
                CLIENT
            )
            .await
            .unwrap(),
        "duplicate"
    );
    let state: String = sqlx::query_scalar("SELECT observed_latest_history_id::text FROM facai.gmail_mailbox_sync WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(acct).fetch_one(&pool).await.unwrap();
    assert_eq!(state, "105");
    store.release_sync_lease(ws, acct, lease).await.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_identity_writers_and_archive_fk_locks_do_not_deadlock() {
    let db = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated fixture");
    let pool = PgPool::connect(&db).await.unwrap();
    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let store = PostgresGmailStore::new(pool.clone(), crypto.clone());
    for operation in ["reauthorize", "revoke", "disconnect"] {
        let email = format!("identity-archive-lock-{operation}@example.test");
        let grant = format!("gmail:{email}");
        let subject = format!("identity-archive-lock-{operation}-sub");
        let (ws, acct) = bind(&store, &email, &subject, "fixture-token").await;
        let credentials = store.read_credentials(ws, acct).await.unwrap().unwrap();
        let lease = Uuid::new_v4();
        assert!(
            store
                .try_acquire_sync_lease(ws, acct, lease, 180)
                .await
                .unwrap()
        );
        let mut worker = pool.begin().await.unwrap();
        let worker_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *worker)
            .await
            .unwrap();
        let revision: Option<i64> =
            sqlx::query_scalar("SELECT facai.gmail_lock_semantic_revision($1,$2,$3)")
                .bind(ws)
                .bind(acct)
                .bind(lease)
                .fetch_one(&mut *worker)
                .await
                .unwrap();
        assert!(revision.is_some());
        // A single-connection pool lets us observe the actual competing Rust store
        // transaction, without replacing its auth/credential/write path with mock SQL.
        let identity_pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&db)
            .await
            .unwrap();
        let identity_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&identity_pool)
            .await
            .unwrap();
        let identity_store = PostgresGmailStore::new(identity_pool, crypto.clone());
        let email_for_task = email.clone();
        let grant_for_task = grant.clone();
        let subject_for_task = subject.clone();
        let version = credentials.token_version;
        let generation = credentials.auth_generation;
        let identity = tokio::spawn(async move {
            match operation {
                "reauthorize" => identity_store
                    .upsert_account_with_tokens(
                        CLIENT,
                        &grant_for_task,
                        &email_for_task,
                        Some(&subject_for_task),
                        None,
                        &tokens("reauthorized-token"),
                    )
                    .await
                    .map(|ids| ids == (ws, acct)),
                "revoke" => {
                    identity_store
                        .mark_auth_revoked_guarded(
                            ws,
                            acct,
                            version,
                            generation,
                            Some(CLIENT),
                            "revoked",
                            "fixture_revoked",
                        )
                        .await
                }
                "disconnect" => {
                    identity_store
                        .disconnect_account_guarded(
                            &grant_for_task,
                            ws,
                            acct,
                            generation,
                            Some(version),
                        )
                        .await
                }
                _ => unreachable!(),
            }
        });
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let blocked: bool = sqlx::query_scalar("SELECT $1 = ANY(pg_blocking_pids($2))")
                    .bind(worker_pid)
                    .bind(identity_pid)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
                if blocked {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{operation} must wait for actual worker sync lock"));
        let message = json!({"id":format!("identity-archive-lock-{operation}-message"),"thread_id":format!("identity-archive-lock-{operation}-thread"),"date":1700000000,"gmail_history_id":"104","direction":"inbound","label_ids":["INBOX"],"subject":"fixture","body_text":"fixture","expected_lease_token":lease});
        let archived: Result<Option<(Uuid,Uuid,bool)>,sqlx::Error>=sqlx::query_as("SELECT local_message_id,local_thread_id,first_persisted FROM facai.gmail_upsert_message_notification_candidate($1,$2,$3,$4)").bind(ws).bind(acct).bind(message).bind(chrono::Utc::now()).fetch_optional(&mut *worker).await;
        if archived.is_ok() {
            worker.commit().await.unwrap();
        } else {
            worker.rollback().await.unwrap();
        }
        let transition = tokio::time::timeout(Duration::from_secs(8), identity)
            .await
            .expect("identity transition completes after archive commit")
            .unwrap();
        assert!(
            archived.is_ok() && transition.is_ok(),
            "real archive/{operation} lock collision: archive={archived:?}, identity={transition:?}"
        );
        assert!(archived.unwrap().expect("archived message persisted").2);
        assert!(
            transition.unwrap(),
            "{operation} applies only to intended identity"
        );
        match operation {
            "reauthorize" => {
                let fresh = store.read_credentials(ws, acct).await.unwrap().unwrap();
                assert!(fresh.token_version > version);
                assert_eq!(fresh.tokens.access_token, "reauthorized-token");
                assert!(
                    !store
                        .mark_auth_revoked_guarded(
                            ws,
                            acct,
                            version,
                            generation,
                            Some(CLIENT),
                            "revoked",
                            "stale_fixture"
                        )
                        .await
                        .unwrap()
                );
            }
            "revoke" => {
                let revoked = store.read_credentials(ws, acct).await.unwrap().unwrap();
                assert!(revoked.token_version > version);
                assert_eq!(revoked.auth_state, "revoked");
            }
            "disconnect" => {
                assert!(store.read_credentials(ws, acct).await.unwrap().is_none());
            }
            _ => unreachable!(),
        }
        assert!(
            !store
                .advance_processed_history_cas(ws, acct, lease, 106, true)
                .await
                .unwrap(),
            "retired lease cannot advance cursor after {operation}"
        );
    }
}
