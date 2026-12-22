use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
    routing::{get, put},
};
use getrich_core::contracts::NylasRegion;
use getrich_db::{
    mail_archive::MailArchiveStore, nylas_bindings::PostgresNylasStore,
    webhook_queue::NylasWebhookQueue,
};
use getrich_integrations::nylas::{NylasClient, NylasSettings};
use getrich_server::{mail_reconciliation::MailReconciliation, mail_worker};
use serde_json::json;
use sqlx::PgPool;
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

const APP: &str = "fixture-rust-history-app";
const GRANT: &str = "fixture-rust-history-grant";
const REGION: &str = "us";

#[derive(Default)]
struct Calls {
    clean_calls: AtomicUsize,
    first_page: AtomicUsize,
    second_page: AtomicUsize,
    first_body: AtomicUsize,
    second_body: AtomicUsize,
    webhook_body: AtomicUsize,
    draining_body: AtomicUsize,
    restart_body: AtomicUsize,
}

async fn pages(
    State(calls): State<Arc<Calls>>,
    Query(query): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    if query.get("select").is_some_and(|s| s == "id") {
        return Json(json!({"data":[{"id":"one"},{"id":"two"}]})).into_response();
    }
    if query.get("page_token").is_some_and(|s| s == "second") {
        if calls.second_page.fetch_add(1, Ordering::SeqCst) == 0 {
            return (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "30")], "").into_response();
        }
        Json(json!({"data":[{"id":"two","thread_id":"thread"}]})).into_response()
    } else {
        calls.first_page.fetch_add(1, Ordering::SeqCst);
        Json(json!({"data":[{"id":"one","thread_id":"thread"},{"id":"one","thread_id":"thread"}], "next_cursor":"second"})).into_response()
    }
}

async fn detail(State(calls): State<Arc<Calls>>, Path(id): Path<String>) -> impl IntoResponse {
    let counter = match id.as_str() {
        "one" => &calls.first_body,
        "two" => &calls.second_body,
        "three" => &calls.webhook_body,
        "four" => &calls.draining_body,
        "five" => &calls.restart_body,
        _ => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({"request_id":"fixture-lookup","error":{"type":"api.not_found_error"}})),
            )
                .into_response();
        }
    };
    counter.fetch_add(1, Ordering::SeqCst);
    if id == "four" {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    }
    Json(
        json!({"data":{"id":id,"thread_id":"thread","body":"fixture full body","date":1700000000,
            "folders": if id == "one" { vec!["SENT"] } else { vec!["inbox"] } }}),
    )
    .into_response()
}

async fn clean_fixture(
    State(calls): State<Arc<Calls>>,
    Query(query): Query<HashMap<String, String>>,
    Json(request): Json<serde_json::Value>,
) -> impl IntoResponse {
    assert_eq!(query["select"], "id,grant_id,conversation");
    assert_eq!(request["ignore_tables"], true);
    assert_eq!(request["html_as_markdown"], false);
    let ids = request["message_id"].as_array().unwrap();
    assert!((1..=10).contains(&ids.len()));
    if calls.clean_calls.fetch_add(1, Ordering::SeqCst) == 0 {
        return (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "30")], "").into_response();
    }
    let rows: Vec<_> = ids.iter().rev().map(|id| {
        json!({"id":id,"grant_id": GRANT, "conversation":format!("Cleaned {}", id.as_str().unwrap())})
    }).collect();
    Json(json!({"data": rows})).into_response()
}

fn worker(pool: &PgPool, base: &str) -> MailReconciliation {
    let fake_key = "synthetic-history-key";
    MailReconciliation {
        archive: MailArchiveStore::new(pool.clone()),
        accounts: PostgresNylasStore::new(pool.clone(), APP, REGION, fake_key, false),
        client: NylasClient::new(),
        settings: NylasSettings {
            application_id: APP.into(),
            region: NylasRegion::Us,
            api_key: fake_key.into(),
            base_url_override: Some(base.into()),
        },
        webhook_destination: None,
        webhook_health: Arc::new(tokio::sync::Mutex::new(None)),
        infra: None,
        archive_dirty: false,
    }
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
async fn real_worker_checkpoint_recovers_and_repairs_without_webhooks() {
    let pg =
        std::env::var("GETRICH_RECONCILE_FIXTURE_OWNER").expect("run disposable fixture harness");
    let sync =
        std::env::var("GETRICH_RECONCILE_FIXTURE_SYNC").expect("run disposable fixture harness");
    for (dsn, user) in [(&pg, "facai_owner"), (&sync, "getrich_mail_sync")] {
        let url = url::Url::parse(dsn).unwrap();
        assert_eq!(url.host_str(), Some("127.0.0.1"));
        assert_eq!(url.path(), "/reconciliation_fixture");
        assert!(url.port().is_some_and(|p| p > 1023 && p != 5432));
        assert_eq!(url.username(), user);
    }
    let owner = PgPool::connect(&pg).await.unwrap();
    let sync = PgPool::connect(&sync).await.unwrap();
    sqlx::query(
        "SELECT facai.upsert_local_nylas_binding($1,$2,$3,'fixture@example.test','google')",
    )
    .bind(APP)
    .bind(REGION)
    .bind(GRANT)
    .execute(&owner)
    .await
    .unwrap();
    // A successful send is not a confirmed Sent copy. Only the later sync
    // from the fake Nylas endpoint may record that positive evidence.
    let send_id: uuid::Uuid = sqlx::query_scalar(
        "INSERT INTO facai.background_jobs(workspace_id,queue,job_type,subject_ref,status,dedupe_key,payload)
         VALUES('00000000-0000-0000-0000-000000000001','mail_send','mail.send','fixture',
         'succeeded','fixture-sent-readback',jsonb_build_object('app_id',$1::text,'region',$2::text,
         'account_id',$3::text,'provider_message_id','one')) RETURNING id",
    )
    .bind(APP)
    .bind(REGION)
    .bind(GRANT)
    .fetch_one(&owner)
    .await
    .unwrap();
    let observed = || {
        sqlx::query_scalar::<_, bool>(
            "SELECT payload ? 'sent_copy_confirmed_at' FROM facai.background_jobs WHERE id=$1",
        )
        .bind(send_id)
        .fetch_one(&owner)
    };
    assert!(!observed().await.unwrap());
    let control = MailArchiveStore::new(owner.clone());
    let status = || control.status(APP, REGION, GRANT);

    let calls = Arc::new(Calls::default());
    let mock = Router::new()
        .route(
            "/v3/grants/fixture-rust-history-grant/folders",
            get(|| async { Json(json!({"data":[{"id":"inbox","attributes":["\\Inbox"]}]})) }),
        )
        .route("/v3/grants/fixture-rust-history-grant/messages", get(pages))
        .route(
            "/v3/grants/fixture-rust-history-grant/messages/clean",
            put(clean_fixture),
        )
        .route(
            "/v3/grants/fixture-rust-history-grant/messages/{id}",
            get(detail),
        )
        .with_state(calls.clone());
    let bind = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", bind.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(bind, mock).await.unwrap() });
    let mut a = worker(&sync, &base);
    let mut b = worker(&sync, &base);

    assert!(
        control
            .claim(APP, REGION, GRANT, "held-fixture")
            .await
            .unwrap()
            .is_some()
    );
    a.tick().await.unwrap();
    assert_eq!(calls.first_page.load(Ordering::SeqCst), 0);
    assert!(
        control
            .commit(APP, REGION, GRANT, "held-fixture", &json!({}))
            .await
            .unwrap()
    );

    let (first, overlap) = tokio::join!(a.tick(), b.tick());
    first.unwrap();
    overlap.unwrap();
    // If the other worker's checkout is scheduled after the first page, it can
    // advance the cursor, but may not download the same page/body.
    assert_eq!(calls.first_page.load(Ordering::SeqCst), 1);
    assert_eq!(calls.first_body.load(Ordering::SeqCst), 1);
    assert_eq!(status().await.unwrap()["cursor"], "second");
    assert!(
        observed().await.unwrap(),
        "the real sync must record exact Sent copy evidence"
    );

    drop(a);
    b.tick().await.unwrap();
    let cp = status().await.unwrap();
    assert_eq!(cp["error"], "provider_limit");
    assert_eq!(cp["cursor"], "second");
    assert_eq!(cp["syncedCount"], 1);
    let n = calls.second_page.load(Ordering::SeqCst);
    b.tick().await.unwrap();
    assert_eq!(calls.second_page.load(Ordering::SeqCst), n);

    // Simulate passage of the Retry-After interval without sleeping.
    sqlx::query("UPDATE facai.mail_sync_state SET checkpoint=checkpoint-'nextAt' WHERE sync_scope='nylas-archive-v1'")
        .execute(&owner).await.unwrap();
    b.clear_rate_limit_cooldown(GRANT);
    for _ in 0..3 {
        b.tick().await.unwrap();
    }
    let cp = status().await.unwrap();
    assert_eq!(cp["state"], "complete");
    assert_eq!(cp["syncedCount"], 2);
    assert!(cp["lastFullAt"].is_string());
    assert_eq!(calls.first_page.load(Ordering::SeqCst), 1);
    assert_eq!(calls.second_body.load(Ordering::SeqCst), 1);
    let stored = control
        .read_message(APP, REGION, GRANT, "thread", "two")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored["body"], "fixture full body");

    // Derivation may fail without touching the original or the archive checkpoint.
    let failed =
        mail_worker::clean_archive_batch(&b.archive, &b.client, &b.settings, GRANT, 10).await;
    assert!(
        matches!(failed, Err(mail_worker::CleanArchiveError::Provider(ref e))
        if e.code == "provider_limit" && e.retry_after.as_deref() == Some("30"))
    );
    assert_eq!(status().await.unwrap()["syncedCount"], 2);
    assert!(
        mail_worker::clean_archive_batch(&b.archive, &b.client, &b.settings, GRANT, 10)
            .await
            .unwrap()
            .is_none(),
        "claimed rows must not be immediately retried"
    );
    sqlx::query("UPDATE facai.mail_message_bodies SET clean_due_at='-infinity'")
        .execute(&owner)
        .await
        .unwrap();
    b.clear_rate_limit_cooldown(GRANT);
    assert_eq!(
        mail_worker::clean_archive_batch(&b.archive, &b.client, &b.settings, GRANT, 10)
            .await
            .unwrap(),
        Some(2)
    );
    let copies: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT m.external_id,b.original_body,b.cleaned_text FROM facai.mail_messages m
         JOIN facai.mail_message_bodies b ON b.message_id=m.id ORDER BY m.external_id",
    )
    .fetch_all(&owner)
    .await
    .unwrap();
    assert_eq!(
        copies,
        vec![
            (
                "one".into(),
                "fixture full body".into(),
                "Cleaned one".into()
            ),
            (
                "two".into(),
                "fixture full body".into(),
                "Cleaned two".into()
            ),
        ]
    );
    assert!(
        b.archive
            .claim_clean_batch(APP, REGION, "another-grant", uuid::Uuid::new_v4(), 10)
            .await
            .unwrap()
            .is_empty()
    );
    let app_can_write: bool = sqlx::query_scalar(
        "SELECT has_function_privilege('getrich_mail_app', 'facai.finish_local_mail_clean(text,text,text,text,uuid,text)', 'EXECUTE')",
    ).fetch_one(&owner).await.unwrap();
    assert!(!app_can_write);

    // Changing the original cancels an in-flight result from an older body.
    sqlx::query(
        "UPDATE facai.mail_message_bodies b SET original_body = original_body || ' edited'
        FROM facai.mail_messages m WHERE b.message_id=m.id AND m.external_id='one'",
    )
    .execute(&owner)
    .await
    .unwrap();
    let old_lease = uuid::Uuid::new_v4();
    assert_eq!(
        b.archive
            .claim_clean_batch(APP, REGION, GRANT, old_lease, 10)
            .await
            .unwrap(),
        vec!["one"]
    );
    sqlx::query(
        "UPDATE facai.mail_message_bodies b SET original_body = original_body || ' again'
        FROM facai.mail_messages m WHERE b.message_id=m.id AND m.external_id='one'",
    )
    .execute(&owner)
    .await
    .unwrap();
    assert!(
        !b.archive
            .finish_clean_body((APP, REGION, GRANT), "one", old_lease, "stale")
            .await
            .unwrap()
    );
    assert_eq!(
        mail_worker::clean_archive_batch(&b.archive, &b.client, &b.settings, GRANT, 10)
            .await
            .unwrap(),
        Some(1)
    );

    sqlx::query("DELETE FROM facai.mail_message_bodies b USING facai.mail_messages m, facai.mail_accounts a WHERE a.provider_application_id=$1 AND m.account_id=a.id AND b.message_id=m.id AND m.external_id='two'")
        .bind(APP).execute(&owner).await.unwrap();
    assert!(control.request_repair(APP, REGION, GRANT).await.unwrap());
    assert!(!control.request_repair(APP, REGION, GRANT).await.unwrap());
    drop(b);
    let worker_connection =
        url::Url::parse(&std::env::var("GETRICH_RECONCILE_FIXTURE_SYNC").unwrap()).unwrap();
    let private = std::env::temp_dir().join(format!("getrich-history-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&private).unwrap();
    let worker_secret = private.join("worker-password");
    // This password was generated exclusively for the disposable database.
    std::fs::write(&worker_secret, worker_connection.password().unwrap()).unwrap();
    let mut process = tokio::process::Command::new(env!("CARGO_BIN_EXE_getrich-mail-worker"))
        .env_clear()
        .env("FACAI_MAIL_DB_HOST", "127.0.0.1")
        .env(
            "FACAI_MAIL_DB_PORT",
            worker_connection.port().unwrap().to_string(),
        )
        .env("FACAI_MAIL_DB_NAME", "reconciliation_fixture")
        .env("FACAI_SYNC_DB_PASSWORD_FILE", &worker_secret)
        .env("NYLAS_API_KEY", "synthetic-history-key")
        .env("NYLAS_CLIENT_ID", APP)
        .env("NYLAS_REGION", REGION)
        .env("GETRICH_ISOLATED_TEST_MODE", "1")
        .env("GETRICH_TEST_NYLAS_API_ORIGIN", &base)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let completed = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let cp = status().await.unwrap();
            if cp["lastManualCompletedAt"].is_string() {
                break cp;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await;
    let cp = completed.expect("production worker executable should consume the manual repair");
    assert_eq!(cp["state"], "complete");
    assert_eq!(cp["syncedCount"], 2);
    assert_eq!(calls.first_body.load(Ordering::SeqCst), 1);
    assert_eq!(calls.second_body.load(Ordering::SeqCst), 2);
    for _ in 0..2 {
        sqlx::query("SELECT facai.enqueue_nylas_webhook($1,$2,$3,$4,'three','message.created')")
            .bind(APP)
            .bind(REGION)
            .bind(GRANT)
            .bind("a".repeat(64))
            .execute(&owner)
            .await
            .unwrap();
    }
    let webhook = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let finished = sqlx::query_scalar::<_, i64>("SELECT count(*) FROM facai.nylas_webhook_jobs WHERE message_ref='three' AND finished_at IS NOT NULL AND last_error IS NULL")
                .fetch_one(&owner).await.unwrap();
            if finished == 1 { break; }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }).await;
    process.kill().await.unwrap();
    std::fs::remove_file(worker_secret).unwrap();
    std::fs::remove_dir(private).unwrap();
    webhook.expect("worker must claim and finish webhook job using the SQL UUID lease");
    assert_eq!(calls.webhook_body.load(Ordering::SeqCst), 1);
    assert_eq!(status().await.unwrap()["syncedCount"], 3);
    async fn assert_finished(owner: &PgPool, message_ref: &str) {
        let finished = sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM facai.nylas_webhook_jobs WHERE message_ref=$1 AND finished_at IS NOT NULL AND last_error IS NULL",
        )
        .bind(message_ref)
        .fetch_one(owner)
        .await
        .unwrap();
        assert_eq!(finished, 1);
    }

    let enqueue = |mail: &'static str, hash: String| {
        sqlx::query("SELECT facai.enqueue_nylas_webhook($1,$2,$3,$4,$5,'message.created')")
            .bind(APP)
            .bind(REGION)
            .bind(GRANT)
            .bind(hash)
            .bind(mail)
            .execute(&owner)
    };
    enqueue("four", "b".repeat(64)).await.unwrap();
    let (cancel, stopping) = tokio::sync::watch::channel(false);
    let settings = worker(&sync, &base).settings;
    let unified_worker = tokio::spawn(mail_worker::run(
        sync.clone(),
        settings.clone(),
        None,
        stopping,
        None,
    ));
    // The provider probe has begun but is still in flight. Shutdown must finish
    // and commit that item, not abandon it or claim a later queued item.
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while calls.draining_body.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    cancel.send(true).unwrap();
    enqueue("five", "c".repeat(64)).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), unified_worker)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_finished(&owner, "four").await;
    assert_eq!(calls.restart_body.load(Ordering::SeqCst), 0);

    // Model a separate process crashing after claiming the remaining event.
    let queue = NylasWebhookQueue::new(sync.clone(), APP, REGION);
    let stale_token = uuid::Uuid::new_v4();
    let abandoned = queue.claim(stale_token).await.unwrap().unwrap();
    assert_eq!(abandoned.message_ref.as_deref(), Some("five"));
    assert!(queue.claim(uuid::Uuid::new_v4()).await.unwrap().is_none());
    sqlx::query(
        "UPDATE facai.nylas_webhook_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",
    )
    .bind(abandoned.id)
    .execute(&owner)
    .await
    .unwrap();

    let (cancel, stopping) = tokio::sync::watch::channel(false);
    let reopened = tokio::spawn(mail_worker::run(
        sync.clone(),
        settings,
        None,
        stopping,
        None,
    ));
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while calls.restart_body.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    cancel.send(true).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), reopened)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    queue
        .finish(abandoned.id, stale_token, None, Some("storage_error"))
        .await
        .unwrap();
    assert_finished(&owner, "five").await;
    assert_eq!(calls.draining_body.load(Ordering::SeqCst), 1);
    assert_eq!(calls.restart_body.load(Ordering::SeqCst), 1);
    assert_eq!(status().await.unwrap()["syncedCount"], 5);
    server.abort();
    malformed_record_preserves_neighbors_unread_and_blocks_unverified_sweep(&owner).await;
    history_head_reopens_between_durable_backfill_pages(&owner).await;
    isolated_detail_and_mailbox_cooldown_recover(&owner, &sync).await;
    network_resume_only_releases_transport_backoff(&owner, &sync).await;
}

async fn network_resume_only_releases_transport_backoff(owner: &PgPool, sync: &PgPool) {
    use axum::response::Response;
    use chrono::Utc;
    use std::time::{Duration, Instant};

    const APP: &str = "fixture-network-resume-app";
    const MAILBOXES: [&str; 5] = [
        "connected-a",
        "connected-b",
        "http-auth",
        "http-429",
        "http-503",
    ];
    let archive = MailArchiveStore::new(owner.clone());
    let state = |grant| archive.status(APP, REGION, grant);
    for grant in MAILBOXES {
        sqlx::query("SELECT facai.upsert_local_nylas_binding($1,'us',$2,$3,'google')")
            .bind(APP)
            .bind(grant)
            .bind(format!("{grant}@example.test"))
            .execute(owner)
            .await
            .unwrap();
        archive
            .claim(APP, REGION, grant, "fixture-initial")
            .await
            .unwrap()
            .unwrap();
        assert!(
            archive
                .commit(
                    APP,
                    REGION,
                    grant,
                    "fixture-initial",
                    &json!({
                        "mode":"incremental","phase":"listing","folders":[null],"folderIndex":0,
                        "cursor":"saved-page","runStartedAt":Utc::now(),"attempts":8,
                        "nextAt": if grant.starts_with("connected") {
                            Some(Utc::now() + chrono::Duration::hours(1))
                        } else { None },
                    })
                )
                .await
                .unwrap()
        );
    }

    let counts = Arc::new(std::sync::Mutex::new(HashMap::<String, usize>::new()));
    let router = Router::new().route(
        "/v3/grants/{grant}/messages",
        get({
            let counts = counts.clone();
            move |Path(grant): Path<String>, Query(query): Query<HashMap<String, String>>| {
                let counts = counts.clone();
                async move {
                    assert_eq!(
                        query.get("page_token").map(String::as_str),
                        Some("saved-page")
                    );
                    *counts.lock().unwrap().entry(grant.clone()).or_default() += 1;
                    let mut res: Response = match grant.as_str() {
                        "http-auth" => StatusCode::UNAUTHORIZED.into_response(),
                        "http-429" => (StatusCode::TOO_MANY_REQUESTS, [("Retry-After", "120")])
                            .into_response(),
                        "http-503" => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                        _ => Json(json!({"data":[]})).into_response(),
                    };
                    res.headers_mut()
                        .insert("Connection", "close".parse().unwrap());
                    res
                }
            }
        }),
    );
    let place = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = place.local_addr().unwrap();
    let base = format!("http://{address}");
    let bootstrap_router = router.clone();
    let bootstrap =
        tokio::spawn(async move { axum::serve(place, bootstrap_router).await.unwrap() });
    let new_worker = || {
        let mut running = worker(sync, &base);
        running.accounts = PostgresNylasStore::new(sync.clone(), APP, REGION, "fake", false);
        running.settings.application_id = APP.into();
        running
    };
    new_worker().tick().await.unwrap();
    assert_eq!(state("http-auth").await.unwrap()["state"], "failed");
    assert_eq!(state("http-429").await.unwrap()["error"], "provider_limit");
    assert_eq!(
        state("http-503").await.unwrap()["error"],
        "provider_rejected"
    );
    for grant in ["http-auth", "http-429", "http-503"] {
        assert!(
            state(grant)
                .await
                .unwrap()
                .get("mailTransportFailedAt")
                .is_none()
        );
    }
    bootstrap.abort();
    let _ = bootstrap.await;
    // Two real connection refusals come before the provider is rebound.
    for grant in ["connected-a", "connected-b"] {
        sqlx::query("UPDATE facai.mail_sync_state s SET checkpoint=checkpoint-'nextAt'
          FROM facai.local_tracking_account($1,'us',$2) a
          WHERE (s.workspace_id,s.account_id,s.sync_scope)=(a.workspace_id,a.account_id,'nylas-archive-v1')")
            .bind(APP).bind(grant).execute(owner).await.unwrap();
    }
    let mut recovering = new_worker();
    recovering.tick().await.unwrap();
    for grant in ["connected-a", "connected-b"] {
        let cp = state(grant).await.unwrap();
        assert!(cp["mailTransportFailedAt"].is_string(), "{grant}: {cp}");
        assert_eq!(cp["cursor"], "saved-page");
        assert_eq!(cp["attempts"], 9);
    }
    let transport_failed = Instant::now();
    let provider = tokio::net::TcpListener::bind(address).await.unwrap();
    let restored = tokio::spawn(async move { axum::serve(provider, router).await.unwrap() });
    // Do not manipulate the transport deadline: the first eligible retry
    // must actually occur after the coalesced interval, not the 30m backoff.
    let resumed_after = tokio::time::timeout(Duration::from_secs(55), async {
        loop {
            recovering.tick().await.unwrap();
            let both_released = {
                let observed = counts.lock().unwrap();
                observed.get("connected-b").copied() == Some(1)
                    && observed.get("connected-a").copied() == Some(1)
            };
            if both_released {
                break transport_failed.elapsed();
            }
            tokio::time::sleep(Duration::from_millis(800)).await;
        }
    })
    .await
    .expect("both backed-off mailboxes should resume when the same listener recovers");
    assert!(
        resumed_after >= Duration::from_secs(44),
        "{resumed_after:?}"
    );
    eprintln!("Verified both transport-backed-off mailboxes resumed at {resumed_after:.2?}");
    assert_eq!(
        *counts.lock().unwrap(),
        HashMap::from([
            ("connected-a".into(), 1),
            ("connected-b".into(), 1),
            ("http-auth".into(), 1),
            ("http-429".into(), 1),
            ("http-503".into(), 1),
        ]),
    );
    for grant in ["connected-a", "connected-b"] {
        assert!(
            state(grant)
                .await
                .unwrap()
                .get("mailTransportFailedAt")
                .is_none()
        );
    }
    let probes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.mail_archive_network_probe WHERE application_id=$1 AND region=$2"
    ).bind(APP).bind(REGION).fetch_one(owner).await.unwrap();
    assert_eq!(probes, 1);
    // A second worker without positive read evidence still cannot reserve a
    // probe during the open window, even with an older backed-off mailbox.
    let grant = "another-parked-mailbox";
    sqlx::query(
        "SELECT facai.upsert_local_nylas_binding($1,'us',$2,'parked@example.test','google')",
    )
    .bind(APP)
    .bind(grant)
    .execute(owner)
    .await
    .unwrap();
    archive
        .claim(APP, REGION, grant, "fixture-extra")
        .await
        .unwrap()
        .unwrap();
    assert!(
        archive
            .commit(
                APP,
                REGION,
                grant,
                "fixture-extra",
                &json!({
                    "state":"retrying","error":"provider_unavailable",
                    "mailTransportFailedAt":Utc::now()-chrono::Duration::seconds(50),
                    "nextAt":Utc::now()+chrono::Duration::minutes(5),
                })
            )
            .await
            .unwrap()
    );
    assert!(
        MailArchiveStore::new(sync.clone())
            .claim_with_network_resume(APP, REGION, grant, "should-wait", None)
            .await
            .unwrap()
            .is_none()
    );
    restored.abort();
}

async fn isolated_detail_and_mailbox_cooldown_recover(owner: &PgPool, sync: &PgPool) {
    use std::sync::atomic::AtomicBool;
    const APP: &str = "fixture-inbound-cooldown-app";
    const GRANT: &str = "fixture-inbound-cooldown-grant";
    sqlx::query(
        "SELECT facai.upsert_local_nylas_binding($1,'us',$2,'cooldown@example.test','google')",
    )
    .bind(APP)
    .bind(GRANT)
    .execute(owner)
    .await
    .unwrap();
    let detail_up = Arc::new(AtomicBool::new(false));
    let list_up = Arc::new(AtomicBool::new(true));
    let detail_calls = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route("/v3/grants/{grant}/messages", get({
            let list_up = list_up.clone();
            move |Query(query): Query<HashMap<String, String>>| {
                let list_up = list_up.clone();
                async move {
                    if !list_up.load(Ordering::SeqCst) {
                        return StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                    let page = if query.contains_key("page_token") {
                        json!({"data":[{"id":"page-two","thread_id":"thread"}]})
                    } else {
                        json!({"data":[{"id":"blocked"},{"id":"page-one","thread_id":"thread"}],"next_cursor":"following"})
                    };
                    Json(page).into_response()
                }
            }
        }))
        .route("/v3/grants/{grant}/messages/{id}", get({
            let detail_up = detail_up.clone();
            let detail_calls = detail_calls.clone();
            move |Path((_grant, id)): Path<(String, String)>| {
                let detail_up = detail_up.clone();
                let detail_calls = detail_calls.clone();
                async move {
                    if id == "blocked" {
                        detail_calls.fetch_add(1, Ordering::SeqCst);
                        if !detail_up.load(Ordering::SeqCst) {
                            return StatusCode::SERVICE_UNAVAILABLE.into_response();
                        }
                    }
                    Json(json!({"data":{"id":id,"thread_id":"thread","body":"durable body","folders":["INBOX"]}})).into_response()
                }
            }
        }));
    let bind = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", bind.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(bind, router).await.unwrap() });
    let new_worker = || {
        let mut worker = worker(sync, &base);
        worker.accounts = PostgresNylasStore::new(sync.clone(), APP, REGION, "fake", false);
        worker.settings.application_id = APP.into();
        worker
    };
    let archive = MailArchiveStore::new(owner.clone());
    let status = || archive.status(APP, REGION, GRANT);
    let due = || {
        sqlx::query(
            "UPDATE facai.mail_sync_state s SET checkpoint =
               CASE WHEN checkpoint ? 'deferredMessages' THEN jsonb_set(checkpoint,
                 '{deferredMessages,blocked,nextRetryAt}', to_jsonb(now()-interval '1 second'))
               ELSE checkpoint END - 'nextAt'
             FROM facai.local_tracking_account($1,'us',$2) a
             WHERE s.sync_scope='nylas-archive-v1'
               AND (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)",
        )
        .bind(APP)
        .bind(GRANT)
        .execute(owner)
    };
    archive
        .claim(APP, REGION, GRANT, "initial-fixture")
        .await
        .unwrap()
        .unwrap();
    assert!(
        archive
            .commit(
                APP,
                REGION,
                GRANT,
                "initial-fixture",
                &json!({
                    "lastFullAt":chrono::Utc::now(),"lastRunAt":chrono::Utc::now()
                })
            )
            .await
            .unwrap()
    );
    let mut running = new_worker();
    running.tick().await.unwrap();
    let cp = status().await.unwrap();
    assert_eq!(
        cp["cursor"], "following",
        "failed detail must not pin the cursor"
    );
    assert_eq!(
        cp["syncedCount"], 1,
        "healthy sibling must already have its body"
    );
    assert_eq!(cp["deferredMessages"]["blocked"]["attempts"], 1);
    drop(running);
    let mut restarted = new_worker();
    restarted.tick().await.unwrap();
    assert_eq!(status().await.unwrap()["syncedCount"], 2);
    assert_eq!(
        detail_calls.load(Ordering::SeqCst),
        1,
        "backoff survives worker rebuild"
    );
    restarted.tick().await.unwrap();
    let partial = status().await.unwrap();
    assert_eq!(partial["state"], "retrying");
    assert!(
        partial["lastSyncedAt"].is_null(),
        "pending body is not a successful sync"
    );
    assert!(
        partial["lastRunAt"].is_string(),
        "scanned-page watermark is still durable"
    );
    detail_up.store(true, Ordering::SeqCst);
    due().await.unwrap();
    restarted.tick().await.unwrap();
    assert_eq!(status().await.unwrap()["syncedCount"], 3);
    assert!(status().await.unwrap().get("deferredMessages").is_none());
    // The next incremental page still returns this ID without a thread_id,
    // so it probes detail for fresh metadata as well as the targeted retry.
    // Neither observation may create a duplicate archive row.
    assert_eq!(detail_calls.load(Ordering::SeqCst), 3);

    // Accelerate only the persisted retry deadline. The real worker counts all
    // consecutive list failures and must remain automatically claimable.
    list_up.store(false, Ordering::SeqCst);
    for _ in 0..9 {
        due().await.unwrap();
        restarted.tick().await.unwrap();
    }
    let cp = status().await.unwrap();
    assert_eq!(cp["attempts"], 9);
    assert_eq!(cp["state"], "retrying");
    assert_eq!(cp["error"], "provider_rejected");
    list_up.store(true, Ordering::SeqCst);
    due().await.unwrap();
    restarted.tick().await.unwrap();
    let cp = status().await.unwrap();
    assert_eq!(
        cp["attempts"], 0,
        "a successful page resets the failure streak"
    );
    assert!(cp.get("error").is_none());
    assert_eq!(
        cp["syncedCount"], 3,
        "replay must not duplicate archived mail"
    );

    // A signed deletion may land for either an archived row or an ID never
    // archived. The worker lookup sees both, scoped to the exact grant.
    let deleted = chrono::Utc::now();
    for id in ["blocked", "never-archived"] {
        archive
            .mark_missing(APP, REGION, GRANT, id, deleted)
            .await
            .unwrap();
    }
    let ids = vec!["blocked".into(), "never-archived".into(), "page-one".into()];
    let lookup = MailArchiveStore::new(sync.clone());
    let verified = lookup
        .confirmed_absences(APP, REGION, GRANT, &ids)
        .await
        .unwrap();
    assert_eq!(verified.len(), 2);
    assert_eq!(verified["blocked"], verified["never-archived"]);
    assert!(
        lookup
            .confirmed_absences(APP, REGION, "other-grant", &ids)
            .await
            .unwrap()
            .is_empty()
    );
    archive
        .write_message(
            APP,
            REGION,
            GRANT,
            None,
            &json!({"id":"blocked","thread_id":"thread","body":"restored synthetic message"}),
            deleted + chrono::Duration::seconds(1),
            None,
        )
        .await
        .unwrap();
    assert!(
        !lookup
            .confirmed_absences(APP, REGION, GRANT, &ids)
            .await
            .unwrap()
            .contains_key("blocked"),
        "a positive provider observation newer than the deletion revokes the tombstone"
    );
    server.abort();
}

async fn malformed_record_preserves_neighbors_unread_and_blocks_unverified_sweep(owner: &PgPool) {
    let app = "fixture-poisoned-page-app";
    let grant = "fixture-poisoned-page-grant";
    sqlx::query(
        "SELECT facai.upsert_local_nylas_binding($1,$2,$3,'fixture@example.test','google')",
    )
    .bind(app)
    .bind(REGION)
    .bind(grant)
    .execute(owner)
    .await
    .unwrap();
    let archive = MailArchiveStore::new(owner.clone());
    archive
        .write_message(
            app,
            REGION,
            grant,
            Some("fixture@example.test"),
            &json!({"id":"unseen","thread_id":"unseen-thread","body":"do not remove"}),
            chrono::Utc::now() - chrono::Duration::days(1),
            None,
        )
        .await
        .unwrap();

    let poison_requests = Arc::new(AtomicUsize::new(0));
    let listing = Router::new()
        .route(
            "/v3/grants/{grant}/messages",
            get(|| async {
                Json(json!({"data":[
                    {"id":"malformed","thread_id":"thread","unread":true,"folders":["INBOX"]},
                    {"id":"healthy","thread_id":"thread","unread":true,"folders":["INBOX"]}
                ]}))
            }),
        )
        .route(
            "/v3/grants/{grant}/messages/{id}",
            get({
                let poison_requests = poison_requests.clone();
                move |Path((_grant, id)): Path<(String, String)>| {
                    let poison_requests = poison_requests.clone();
                    async move {
                        if id == "malformed" && poison_requests.fetch_add(1, Ordering::SeqCst) == 0 {
                            Json(json!({"data":{"id":id,"thread_id":"thread","body":null}}))
                                .into_response()
                        } else if id == "unseen" {
                            (StatusCode::NOT_FOUND, Json(json!({"request_id":"fixture-lookup","error":{"type":"api.not_found_error"}})))
                                .into_response()
                        } else {
                            Json(json!({"data":{"id":id,"thread_id":"thread","body":"complete synthetic body"}}))
                                .into_response()
                        }
                    }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let service = tokio::spawn(async move { axum::serve(listener, listing).await.unwrap() });
    let mut runtime = worker(owner, &base);
    runtime.accounts = PostgresNylasStore::new(owner.clone(), app, REGION, "fake", false);
    runtime.settings.application_id = app.into();
    for _ in 0..4 {
        runtime.tick().await.unwrap();
    }

    let state: serde_json::Value =
        sqlx::query_scalar("SELECT facai.status_local_mail_archive($1,$2,$3)")
            .bind(app)
            .bind(REGION)
            .bind(grant)
            .fetch_one(owner)
            .await
            .unwrap();
    assert_eq!(state["state"], "complete");
    assert!(state["lastCompletedAt"].is_string());
    assert_eq!(state["badBodies"]["malformed"]["attempts"], 1);
    let rows: Vec<(String, Option<bool>, bool, bool)> = sqlx::query_as(
        "SELECT m.external_id,m.unread,m.deleted_at IS NOT NULL,b.message_id IS NOT NULL
         FROM facai.local_tracking_account($1,$2,$3) a JOIN facai.mail_messages m USING(workspace_id,account_id)
         LEFT JOIN facai.mail_message_bodies b ON (b.workspace_id,b.account_id,b.message_id)=(m.workspace_id,m.account_id,m.id)
         ORDER BY m.external_id",
    )
    .bind(app)
    .bind(REGION)
    .bind(grant)
    .fetch_all(owner)
    .await
    .unwrap();
    assert_eq!(
        rows,
        vec![
            ("healthy".into(), Some(true), false, true),
            ("malformed".into(), Some(true), false, false),
            ("unseen".into(), None, true, true),
        ]
    );

    archive.request_repair(app, REGION, grant).await.unwrap();
    for _ in 0..4 {
        runtime.tick().await.unwrap();
    }
    let state: serde_json::Value =
        sqlx::query_scalar("SELECT facai.status_local_mail_archive($1,$2,$3)")
            .bind(app)
            .bind(REGION)
            .bind(grant)
            .fetch_one(owner)
            .await
            .unwrap();
    assert_eq!(state["state"], "complete");
    assert!(state["lastCompletedAt"].is_string());
    assert_eq!(poison_requests.load(Ordering::SeqCst), 2);
    let first_body = archive
        .read_message(app, REGION, grant, "thread", "malformed")
        .await
        .unwrap()
        .expect("repair must persist the recovered canonical body");
    assert_eq!(first_body["body"], "complete synthetic body");
    assert_eq!(first_body["unread"], true);

    // Recreate only the durable state after eight malformed body attempts.
    // A fresh manual request still gets a bounded, real provider retry.
    sqlx::query(
        "DELETE FROM facai.mail_message_bodies b USING facai.mail_messages m,
         facai.local_tracking_account($1,$2,$3) a WHERE m.external_id='malformed'
         AND (m.workspace_id,m.account_id)=(a.workspace_id,a.account_id)
         AND (b.workspace_id,b.account_id,b.message_id)=(m.workspace_id,m.account_id,m.id)",
    )
    .bind(app)
    .bind(REGION)
    .bind(grant)
    .execute(owner)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE facai.mail_sync_state s SET checkpoint=jsonb_set(checkpoint,'{badBodies}',
         '{\"malformed\":{\"attempts\":8,\"manual\":true}}'::jsonb)
         FROM facai.local_tracking_account($1,$2,$3) a
         WHERE (s.workspace_id,s.account_id,s.sync_scope)=(a.workspace_id,a.account_id,'nylas-archive-v1')",
    ).bind(app).bind(REGION).bind(grant).execute(owner).await.unwrap();
    assert!(archive.request_repair(app, REGION, grant).await.unwrap());
    for _ in 0..4 {
        runtime.tick().await.unwrap();
    }
    let second = archive.status(app, REGION, grant).await.unwrap();
    assert_eq!(second["state"], "complete");
    assert_ne!(
        state["lastManualCompletedAt"],
        second["lastManualCompletedAt"]
    );
    assert_eq!(poison_requests.load(Ordering::SeqCst), 3);
    assert_eq!(
        archive
            .read_message(app, REGION, grant, "thread", "malformed")
            .await
            .unwrap()
            .unwrap()["body"],
        first_body["body"]
    );
    let outcome = archive
        .write_message_body_only(
            (app, REGION, grant),
            "thread",
            "unseen",
            chrono::Utc::now(),
            "must not resurrect",
        )
        .await
        .unwrap();
    assert_eq!(
        outcome,
        getrich_db::mail_archive::MailArchiveBodyFill::Protected
    );
    let existing = archive
        .write_message_body_only(
            (app, REGION, grant),
            "thread",
            "malformed",
            chrono::Utc::now(),
            "must not replace",
        )
        .await
        .unwrap();
    assert_eq!(
        existing,
        getrich_db::mail_archive::MailArchiveBodyFill::Available
    );
    assert_eq!(
        archive
            .read_message(app, REGION, grant, "thread", "malformed")
            .await
            .unwrap()
            .unwrap()["body"],
        first_body["body"]
    );
    service.abort();
}

async fn history_head_reopens_between_durable_backfill_pages(owner: &PgPool) {
    use std::sync::atomic::AtomicBool;

    const APP_ID: &str = "fixture-history-head-app";
    const GRANT_ID: &str = "fixture-history-head-mailbox";
    sqlx::query(
        "SELECT facai.upsert_local_nylas_binding($1,'us',$2,'history@example.test','google')",
    )
    .bind(APP_ID)
    .bind(GRANT_ID)
    .execute(owner)
    .await
    .unwrap();
    let arrived = Arc::new(AtomicBool::new(false));
    let head_calls = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route("/v3/grants/{grant}/messages", get({
            let arrived = arrived.clone();
            let head_calls = head_calls.clone();
            move |Query(q): Query<HashMap<String, String>>| {
                let arrived = arrived.clone();
                let head_calls = head_calls.clone();
                async move {
                    let row = |id, role| json!({"id":id,"thread_id":"thread","folders":[role],"unread":true});
                    let token = q.get("page_token").map(String::as_str);
                    if let Some(since) = q.get("received_after") {
                        assert!(arrived.load(Ordering::SeqCst));
                        let seconds = since.parse::<i64>().unwrap();
                        assert!((280..=320).contains(&(chrono::Utc::now().timestamp() - seconds)));
                        head_calls.fetch_add(1, Ordering::SeqCst);
                        return Json(if token.is_none() {
                            json!({"data":[row("incoming","INBOX")],"next_cursor":"fresh-2"})
                        } else {
                            assert_eq!(token, Some("fresh-2"));
                            // Provider overlap must remain one durable message.
                            json!({"data":[row("incoming","INBOX"),row("outgoing","SENT")]})
                        });
                    }
                    let (id, cursor) = if token.is_none() {
                        ("old-one", "history-1")
                    } else {
                        assert_eq!(token, Some("history-1"));
                        ("old-two", "history-2")
                    };
                    Json(json!({"data":[row(id,"INBOX")],"next_cursor":cursor}))
                }
            }
        }))
        .route(
            "/v3/grants/{grant}/messages/{id}",
            get(|Path((_grant, id)): Path<(String, String)>| async move {
                Json(json!({"data":{"id":id,"thread_id":"thread","date":chrono::Utc::now().timestamp(),"body":"synthetic body"}}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let new_worker = || {
        let mut sync = worker(owner, &base);
        sync.accounts = PostgresNylasStore::new(owner.clone(), APP_ID, REGION, "fake", false);
        sync.settings.application_id = APP_ID.to_owned();
        sync
    };
    let status = || async {
        sqlx::query_scalar::<_, serde_json::Value>(
            "SELECT facai.status_local_mail_archive($1,'us',$2)",
        )
        .bind(APP_ID)
        .bind(GRANT_ID)
        .fetch_one(owner)
        .await
        .unwrap()
    };
    let mut sync = new_worker();
    sync.tick().await.unwrap();
    assert_eq!(status().await["cursor"], "history-1");
    arrived.store(true, Ordering::SeqCst);
    sqlx::query("UPDATE facai.mail_sync_state s
        SET checkpoint=checkpoint||jsonb_build_object('historyHeadNextAt',now()-interval '1 second')
        FROM facai.local_tracking_account($1,'us',$2) a WHERE (s.workspace_id,s.account_id)=(a.workspace_id,a.account_id)")
        .bind(APP_ID).bind(GRANT_ID).execute(owner).await.unwrap();
    sync.tick().await.unwrap();
    let first = status().await;
    assert_eq!(first["cursor"], "history-1");
    assert_eq!(first["historyHead"]["cursor"], "fresh-2");
    assert!(first["lastCompletedAt"].is_null());
    drop(sync);
    let mut resumed = new_worker();
    resumed.tick().await.unwrap();
    assert_eq!(status().await["cursor"], "history-2");
    resumed.tick().await.unwrap();
    let final_state = status().await;
    assert_eq!(final_state["cursor"], "history-2");
    assert!(final_state["lastCompletedAt"].is_null());
    assert_eq!(head_calls.load(Ordering::SeqCst), 2);
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT m.external_id FROM facai.local_tracking_account($1,'us',$2) a
         JOIN facai.mail_messages m USING(workspace_id,account_id)
         WHERE m.deleted_at IS NULL ORDER BY m.external_id",
    )
    .bind(APP_ID)
    .bind(GRANT_ID)
    .fetch_all(owner)
    .await
    .unwrap();
    assert_eq!(ids, ["incoming", "old-one", "old-two", "outgoing"]);
    server.abort();
}
