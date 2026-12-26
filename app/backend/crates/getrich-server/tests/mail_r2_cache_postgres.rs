use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::{
    Router,
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::IntoResponse,
    routing::get,
};
use chrono::Utc;
use getrich_core::crypto::CredentialCrypto;
use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore};
use getrich_server::mail_asset_reader::{
    MailAssetCacheKey, MailAssetCachePort, compute_part_source_revision,
};
use getrich_server::mail_r2_cache::{MailR2Config, R2MailAssetCache, invalidate_account_assets};
use sqlx::PgPool;
use tokio::sync::Mutex;
use uuid::Uuid;

#[derive(Default)]
struct MockR2State {
    objects: Mutex<HashMap<String, Vec<u8>>>,
    put_calls: AtomicUsize,
    get_calls: AtomicUsize,
    delete_calls: AtomicUsize,
    hold_next_put: Mutex<Option<Arc<tokio::sync::Notify>>>,
    put_started: Arc<tokio::sync::Notify>,
}

async fn r2_get_handler(
    State(state): State<Arc<MockR2State>>,
    Path((bucket, key)): Path<(String, String)>,
) -> impl IntoResponse {
    state.get_calls.fetch_add(1, Ordering::SeqCst);
    let full = format!("{bucket}/{key}");
    let guard = state.objects.lock().await;
    match guard.get(&full) {
        Some(bytes) => (StatusCode::OK, bytes.clone()).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn r2_put_handler(
    State(state): State<Arc<MockR2State>>,
    Path((bucket, key)): Path<(String, String)>,
    body: Bytes,
) -> impl IntoResponse {
    state.put_calls.fetch_add(1, Ordering::SeqCst);
    let gate = state.hold_next_put.lock().await.take();
    if let Some(notify) = gate {
        state.put_started.notify_one();
        notify.notified().await;
    }
    let full = format!("{bucket}/{key}");
    state.objects.lock().await.insert(full, body.to_vec());
    StatusCode::OK
}

async fn r2_delete_handler(
    State(state): State<Arc<MockR2State>>,
    Path((bucket, key)): Path<(String, String)>,
) -> impl IntoResponse {
    state.delete_calls.fetch_add(1, Ordering::SeqCst);
    let full = format!("{bucket}/{key}");
    state.objects.lock().await.remove(&full);
    StatusCode::NO_CONTENT
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via run-rust-postgres.sh"]
async fn low_privilege_role_executes_r2_cold_write_hot_read_reauth_and_invalidation() {
    let app_pool = PgPool::connect(&std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").unwrap())
        .await
        .unwrap();
    let owner_pool =
        PgPool::connect(&std::env::var("GETRICH_INTEGRATIONS_E2E_OWNER_DB_URL").unwrap())
            .await
            .unwrap();

    // Verify getrich_mail_app cannot directly query mail_asset_refs or mail_asset_cache tables.
    let raw_table_res = sqlx::query_scalar::<_, i64>("SELECT count(*) FROM facai.mail_asset_refs")
        .fetch_one(&app_pool)
        .await;
    assert!(
        raw_table_res.is_err(),
        "getrich_mail_app must not have raw table SELECT on facai.mail_asset_refs"
    );

    let store = PostgresGmailStore::new(
        app_pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let email = "r2-cache-fixture@example.test";
    let (ws, acct) = store
        .upsert_account_with_tokens(
            "r2-test-client",
            &format!("gmail:{email}"),
            email,
            Some("r2-sub-1"),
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

    // Insert an archived thread & message via owner_pool for fixture setup.
    let thr_id = Uuid::new_v4();
    let msg_id = Uuid::new_v4();
    let ext_msg_id = "gmail-msg-r2-1";
    sqlx::query(
        "INSERT INTO facai.mail_threads (workspace_id, account_id, id, external_id, subject)
         VALUES ($1, $2, $3, 'gmail-thr-r2-1', 'R2 Fixture')",
    )
    .bind(ws)
    .bind(acct)
    .bind(thr_id)
    .execute(&owner_pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO facai.mail_messages (workspace_id, account_id, thread_id, id, external_id, subject, direction)
         VALUES ($1, $2, $3, $4, $5, 'R2 Fixture', 'inbound')",
    )
    .bind(ws)
    .bind(acct)
    .bind(thr_id)
    .bind(msg_id)
    .bind(ext_msg_id)
    .execute(&owner_pool)
    .await
    .unwrap();

    // Start local mock R2 HTTP server.
    let r2_state = Arc::new(MockR2State::default());
    let router = Router::new()
        .route(
            "/{bucket}/{*key}",
            get(r2_get_handler)
                .put(r2_put_handler)
                .delete(r2_delete_handler),
        )
        .with_state(Arc::clone(&r2_state));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let config = MailR2Config {
        enabled: true,
        bucket: "getrich-storage".to_string(),
        endpoint: format!("http://{addr}"),
        region: "auto".to_string(),
        access_key_id: "test-access-key".to_string(),
        secret_access_key: "test-secret-key".to_string(),
        request_timeout: Duration::from_secs(5),
    };
    let r2_cache = R2MailAssetCache::new(config, app_pool.clone());

    let (_, _, _, _, _, init_gen) = store
        .resolve_account_identity(&format!("gmail:{email}"))
        .await
        .unwrap()
        .unwrap();

    let png_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4];
    let rev = compute_part_source_revision(
        "part-1",
        "image/png",
        Some(png_bytes.len() as u64),
        Some("shot@test"),
    );
    let key = MailAssetCacheKey {
        workspace_id: ws,
        account_id: acct,
        auth_generation: i64::from(init_gen),
        asset_id: None,
        external_message_id: ext_msg_id.to_string(),
        part_ref: "part-1".to_string(),
        cid: Some("shot@test".to_string()),
        source_revision: rev.clone(),
        is_inline_only: true,
    };

    // Verify ensure_mail_asset_refs_batch works under getrich_mail_app role.
    let ensured: Vec<(String, Uuid, String, i64)> = sqlx::query_as(
        "SELECT part_ref, asset_id, source_revision, auth_generation
         FROM facai.ensure_mail_asset_refs_batch($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(init_gen))
    .bind(ext_msg_id)
    .bind(vec!["part-1".to_string()])
    .bind(vec!["shot@test".to_string()])
    .bind(vec!["cid".to_string()])
    .bind(vec!["image/png".to_string()])
    .bind(vec![png_bytes.len() as i64])
    .bind(vec![rev.clone()])
    .fetch_all(&app_pool)
    .await
    .unwrap();
    assert_eq!(
        ensured.len(),
        1,
        "ensure_mail_asset_refs_batch must return 1 row"
    );

    // 1. Cold read misses without hitting R2.
    assert!(r2_cache.get_original(&key).await.is_none());
    assert_eq!(r2_state.get_calls.load(Ordering::SeqCst), 0);

    // 2. Async backfill stores under mail/cid/{ws}/{acct}/{asset}/{gen}.
    r2_cache
        .put_original_async(
            key.clone(),
            "image/png".to_string(),
            Arc::new(png_bytes.clone()),
        )
        .await;
    assert_eq!(r2_state.put_calls.load(Ordering::SeqCst), 1);
    {
        let objects = r2_state.objects.lock().await;
        let stored_key = objects.keys().next().unwrap();
        assert!(
            stored_key.starts_with(&format!("getrich-storage/mail/cid/{ws}/{acct}/")),
            "unexpected object key: {stored_key}"
        );
    }

    // 3. Hot read hits R2 directly and returns identical bytes.
    let hit = r2_cache.get_original(&key).await.unwrap();
    assert_eq!(hit, png_bytes);
    assert_eq!(r2_state.get_calls.load(Ordering::SeqCst), 1);

    // 4. Disconnect + reauthorization bumps auth_generation -> old generation is rejected immediately, new generation works.
    sqlx::query("UPDATE facai.mail_accounts SET disconnected_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(acct)
        .execute(&owner_pool)
        .await
        .unwrap();
    let _ = store
        .upsert_account_with_tokens(
            "r2-test-client",
            &format!("gmail:{email}"),
            email,
            Some("r2-sub-1"),
            None,
            &GmailOAuthTokens {
                access_token: "fixture-access-2".into(),
                refresh_token: "fixture-refresh-2".into(),
                expires_at_ms: Utc::now().timestamp_millis() + 3_600_000,
                scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
                token_type: "Bearer".into(),
            },
        )
        .await
        .unwrap();
    let (_, _, _, _, _, new_gen) = store
        .resolve_account_identity(&format!("gmail:{email}"))
        .await
        .unwrap()
        .unwrap();
    assert!(new_gen >= 2);
    assert!(r2_cache.get_original(&key).await.is_none());

    let mut key_gen2 = key.clone();
    key_gen2.auth_generation = i64::from(new_gen);
    // Projection of new metadata must not adopt bytes from the old authorization.
    let _ = sqlx::query_as::<_, (String, Uuid, String, i64)>(
        "SELECT part_ref, asset_id, source_revision, auth_generation FROM facai.ensure_mail_asset_refs_batch($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false)"
    )
    .bind(ws).bind(acct).bind(i64::from(new_gen)).bind(ext_msg_id)
    .bind(vec![key.part_ref.clone()]).bind(vec![key.cid.clone().unwrap_or_default()])
    .bind(vec!["cid".to_string()]).bind(vec!["image/png".to_string()])
    .bind(vec![png_bytes.len() as i64]).bind(vec![key.source_revision.clone()])
    .fetch_one(&app_pool).await.unwrap();
    assert!(r2_cache.get_original(&key_gen2).await.is_none());
    r2_cache
        .put_original_async(
            key_gen2.clone(),
            "image/png".to_string(),
            Arc::new(png_bytes.clone()),
        )
        .await;
    assert_eq!(r2_state.put_calls.load(Ordering::SeqCst), 2);
    assert_eq!(r2_cache.get_original(&key_gen2).await.unwrap(), png_bytes);

    // 5. Account invalidation removes pointer and issues R2 DELETE.
    invalidate_account_assets(&app_pool, Some(&r2_cache), ws, acct, i64::from(new_gen)).await;
    assert!(r2_state.delete_calls.load(Ordering::SeqCst) >= 1);
    assert!(r2_cache.get_original(&key_gen2).await.is_none());

    // 6. Held PUT ACK race: late rev-old cannot revert rev-new or skip orphan cleanup.
    let rev_old =
        compute_part_source_revision("part-race", "image/png", Some(12), Some("race@test"));
    let rev_new =
        compute_part_source_revision("part-race", "image/png", Some(16), Some("race@test"));
    let old_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 9, 9, 9, 9];
    let new_bytes = vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 7, 7, 7, 7, 7, 7, 7, 7,
    ];

    // Establish rev_old first.
    let ensured_old: (String, Uuid, String, i64) = sqlx::query_as(
        "SELECT part_ref, asset_id, source_revision, auth_generation
         FROM facai.ensure_mail_asset_refs_batch($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind(ext_msg_id)
    .bind(vec!["part-race".to_string()])
    .bind(vec!["race@test".to_string()])
    .bind(vec!["cid".to_string()])
    .bind(vec!["image/png".to_string()])
    .bind(vec![12_i64])
    .bind(vec![rev_old.clone()])
    .fetch_one(&app_pool)
    .await
    .unwrap();
    let race_asset_id = ensured_old.1;

    // Hold the PUT for rev_old in flight.
    let release_old_put = Arc::new(tokio::sync::Notify::new());
    *r2_state.hold_next_put.lock().await = Some(Arc::clone(&release_old_put));
    let key_old = MailAssetCacheKey {
        workspace_id: ws,
        account_id: acct,
        auth_generation: i64::from(new_gen),
        asset_id: Some(race_asset_id),
        external_message_id: ext_msg_id.to_string(),
        part_ref: "part-race".to_string(),
        cid: Some("race@test".to_string()),
        source_revision: rev_old.clone(),
        is_inline_only: true,
    };
    let r2_clone = R2MailAssetCache::new(
        MailR2Config {
            enabled: true,
            bucket: "getrich-storage".to_string(),
            endpoint: format!("http://{addr}"),
            region: "auto".to_string(),
            access_key_id: "test-access-key".to_string(),
            secret_access_key: "test-secret-key".to_string(),
            request_timeout: Duration::from_secs(5),
        },
        app_pool.clone(),
    );
    let old_task = tokio::spawn(async move {
        r2_clone
            .put_original_async(key_old, "image/png".to_string(), Arc::new(old_bytes))
            .await;
    });
    r2_state.put_started.notified().await;

    // While rev_old PUT is held, authoritative projection upgrades part-race to rev_new and commits rev_new.
    let ensured_new: (String, Uuid, String, i64) = sqlx::query_as(
        "SELECT part_ref, asset_id, source_revision, auth_generation
         FROM facai.ensure_mail_asset_refs_batch($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind(ext_msg_id)
    .bind(vec!["part-race".to_string()])
    .bind(vec!["race@test".to_string()])
    .bind(vec!["cid".to_string()])
    .bind(vec!["image/png".to_string()])
    .bind(vec![16_i64])
    .bind(vec![rev_new.clone()])
    .fetch_one(&app_pool)
    .await
    .unwrap();
    assert_eq!(ensured_new.1, race_asset_id);
    assert_eq!(ensured_new.2, rev_new);

    let key_new = MailAssetCacheKey {
        workspace_id: ws,
        account_id: acct,
        auth_generation: i64::from(new_gen),
        asset_id: Some(race_asset_id),
        external_message_id: ext_msg_id.to_string(),
        part_ref: "part-race".to_string(),
        cid: Some("race@test".to_string()),
        source_revision: rev_new.clone(),
        is_inline_only: true,
    };
    r2_cache
        .put_original_async(
            key_new.clone(),
            "image/png".to_string(),
            Arc::new(new_bytes.clone()),
        )
        .await;

    // Release held rev_old PUT: upsert must return false and delete the orphan rev_old object.
    let deletes_before = r2_state.delete_calls.load(Ordering::SeqCst);
    release_old_put.notify_one();
    old_task.await.unwrap();
    // Rejected publication is reclaimed through durable worker, not direct DELETE.
    let _ = r2_cache.drain_delete_queue_once(32).await;
    assert!(r2_state.delete_calls.load(Ordering::SeqCst) > deletes_before);

    // Authoritative revision remains rev_new and hot read returns new_bytes.
    assert_eq!(r2_cache.get_original(&key_new).await.unwrap(), new_bytes);

    // Stale written_at upsert must return false (never report fake true).
    let stale_accepted = sqlx::query_scalar::<_, bool>(
        "SELECT facai.upsert_mail_asset_cache($1, $2, $3, $4, $5, 'original', $6, $7, $8, 'image/png', 'deadbeef', now() - interval '1 hour', now() + interval '29 days')",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind(race_asset_id)
    .bind(&rev_new)
    .bind(Uuid::new_v4())
    .bind(format!("mail/cid/{ws}/{acct}/{race_asset_id}/stale-gen"))
    .bind(16_i64)
    .fetch_one(&app_pool)
    .await
    .unwrap();
    assert!(!stale_accepted, "stale written_at upsert must return false");

    // Physical R2 object 404 invalidates only that pointer and falls back cleanly.
    r2_state.objects.lock().await.clear();
    assert!(r2_cache.get_original(&key_new).await.is_none());

    // Expired pointer with physical object still in R2 must issue 0 R2 GET calls.
    let exp_gen = Uuid::new_v4();
    let exp_obj = format!("mail/cid/{ws}/{acct}/{race_asset_id}/{exp_gen}");
    r2_state
        .objects
        .lock()
        .await
        .insert(format!("getrich-storage/{exp_obj}"), new_bytes.clone());
    sqlx::query(
        "INSERT INTO facai.mail_asset_cache (asset_id, source_revision, variant, generation, object_key, byte_size, mime, digest, written_at, expires_at)
         VALUES ($1, $2, 'original', $3, $4, 16, 'image/png', 'digest', now() - interval '31 days', now() - interval '1 day')",
    )
    .bind(race_asset_id)
    .bind(&rev_new)
    .bind(exp_gen)
    .bind(&exp_obj)
    .execute(&owner_pool)
    .await
    .unwrap();
    let gets_before = r2_state.get_calls.load(Ordering::SeqCst);
    assert!(r2_cache.get_original(&key_new).await.is_none());
    assert_eq!(r2_state.get_calls.load(Ordering::SeqCst), gets_before);

    // 7. F03: Late detail projection (p_allow_revision_update=false) cannot revert rev_new back to rev_old.
    let detail_late: (String, Option<String>, String, Uuid, String, i64) = sqlx::query_as(
        "SELECT part_ref, cid, part_kind, asset_id, source_revision, auth_generation
         FROM facai.ensure_mail_asset_refs_for_message_uuid($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(msg_id)
    .bind(vec!["part-race".to_string()])
    .bind(vec!["race@test".to_string()])
    .bind(vec!["cid".to_string()])
    .bind(vec!["image/png".to_string()])
    .bind(vec![12_i64])
    .bind(vec![rev_old.clone()])
    .fetch_one(&app_pool)
    .await
    .unwrap();
    assert_eq!(
        detail_late.4, rev_new,
        "late detail projection must not revert source_revision"
    );

    // 8. No-op read projection must not dirty updated_at on mail_asset_refs.
    let updated_before: chrono::DateTime<Utc> = sqlx::query_scalar(
        "SELECT updated_at FROM facai.mail_asset_refs WHERE message_id = $1 AND part_ref = 'part-race'",
    )
    .bind(msg_id)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let _noop: Vec<(String, Option<String>, String, Uuid, String, i64)> = sqlx::query_as(
        "SELECT part_ref, cid, part_kind, asset_id, source_revision, auth_generation
         FROM facai.ensure_mail_asset_refs_for_message_uuid($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(msg_id)
    .bind(vec!["part-race".to_string()])
    .bind(vec!["race@test".to_string()])
    .bind(vec!["cid".to_string()])
    .bind(vec!["image/png".to_string()])
    .bind(vec![12_i64])
    .bind(vec![rev_new.clone()])
    .fetch_all(&app_pool)
    .await
    .unwrap();
    let updated_after: chrono::DateTime<Utc> = sqlx::query_scalar(
        "SELECT updated_at FROM facai.mail_asset_refs WHERE message_id = $1 AND part_ref = 'part-race'",
    )
    .bind(msg_id)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    assert_eq!(
        updated_before, updated_after,
        "unchanged projection read must not bump updated_at"
    );

    // 9. Persistent R2 delete queue: active pointer protection + retry backoff + 404 idempotency.
    let _ = r2_cache.drain_delete_queue_once(32).await;
    let active_generation = Uuid::new_v4();
    let active_key = format!("mail/cid/{ws}/{acct}/{race_asset_id}/{active_generation}");
    sqlx::query(
        "INSERT INTO facai.mail_asset_cache (asset_id, source_revision, variant, generation, object_key, byte_size, mime, digest, written_at, expires_at)
         VALUES ($1, $2, 'original', $3, $4, 16, 'image/png', 'digest', now(), now() + interval '30 days')
         ON CONFLICT (asset_id, source_revision, variant) DO UPDATE SET generation = EXCLUDED.generation, object_key = EXCLUDED.object_key, expires_at = EXCLUDED.expires_at",
    )
    .bind(race_asset_id)
    .bind(&rev_new)
    .bind(active_generation)
    .bind(&active_key)
    .execute(&owner_pool)
    .await
    .unwrap();
    let _ = r2_cache.drain_delete_queue_once(32).await;
    sqlx::query("SELECT facai.enqueue_mail_r2_delete($1, $2, $3, $4, $5, 'test_active_guard')")
        .bind(ws)
        .bind(acct)
        .bind(race_asset_id)
        .bind(active_generation)
        .bind(&active_key)
        .execute(&app_pool)
        .await
        .unwrap();
    let orphan_generation = Uuid::new_v4();
    let orphan_key = format!("mail/cid/{ws}/{acct}/{race_asset_id}/{orphan_generation}");
    sqlx::query("SELECT facai.enqueue_mail_r2_delete($1, $2, $3, $4, $5, 'test_orphan')")
        .bind(ws)
        .bind(acct)
        .bind(race_asset_id)
        .bind(orphan_generation)
        .bind(&orphan_key)
        .execute(&app_pool)
        .await
        .unwrap();
    r2_state
        .objects
        .lock()
        .await
        .insert(format!("getrich-storage/{active_key}"), new_bytes.clone());
    // Even the low-privilege application role cannot queue a permanent Chat object.
    let unrelated = "chat/att/fixture-user-file";
    r2_state
        .objects
        .lock()
        .await
        .insert(format!("getrich-storage/{unrelated}"), vec![1]);
    sqlx::query("SELECT facai.enqueue_mail_r2_delete($1, $2, $3, $4, $5, 'test_unrelated')")
        .bind(ws)
        .bind(acct)
        .bind(race_asset_id)
        .bind(Uuid::new_v4())
        .bind(unrelated)
        .execute(&app_pool)
        .await
        .unwrap();
    let (completed, failed) = r2_cache.drain_delete_queue_once(32).await;
    assert_eq!(failed, 0);
    assert_eq!(
        completed, 1,
        "only unreferenced orphan_key should be deleted"
    );
    assert!(
        r2_state
            .objects
            .lock()
            .await
            .contains_key(&format!("getrich-storage/{active_key}")),
        "active pointer object must never be deleted by queue"
    );
    assert!(
        r2_state
            .objects
            .lock()
            .await
            .contains_key(&format!("getrich-storage/{unrelated}"))
    );

    // The expired prior generation must be queued atomically when replaced.
    sqlx::query(
        "UPDATE facai.mail_asset_cache SET expires_at=now()-interval '1 second' WHERE asset_id=$1",
    )
    .bind(race_asset_id)
    .execute(&owner_pool)
    .await
    .unwrap();
    r2_cache
        .put_original_async(
            key_new.clone(),
            "image/png".into(),
            Arc::new(new_bytes.clone()),
        )
        .await;
    // The new pointer is authoritative; old bytes are only removed by queue drain.
    assert_eq!(r2_cache.get_original(&key_new).await.unwrap(), new_bytes);
    let (reclaimed, failed) = r2_cache.drain_delete_queue_once(32).await;
    assert!(reclaimed >= 1);
    assert_eq!(failed, 0);
    assert!(
        !r2_state
            .objects
            .lock()
            .await
            .contains_key(&format!("getrich-storage/{active_key}"))
    );

    // Uncertain uploads have a persistent intent before PUT; simulate restart
    // after a successful PUT but before pointer publication.
    let lost_generation = Uuid::new_v4();
    let lost_key = format!("mail/cid/{ws}/{acct}/{race_asset_id}/{lost_generation}");
    let reserved =
        sqlx::query_scalar::<_, bool>("SELECT facai.reserve_mail_r2_upload($1,$2,$3,$4,$5)")
            .bind(ws)
            .bind(acct)
            .bind(race_asset_id)
            .bind(lost_generation)
            .bind(&lost_key)
            .fetch_one(&app_pool)
            .await
            .unwrap();
    assert!(reserved);
    r2_state
        .objects
        .lock()
        .await
        .insert(format!("getrich-storage/{lost_key}"), vec![1, 2, 3]);
    sqlx::query("UPDATE facai.mail_r2_delete_queue SET next_retry_at=now()-interval '1 second' WHERE object_key=$1")
        .bind(&lost_key).execute(&owner_pool).await.unwrap();
    let (reclaimed, failed) = r2_cache.drain_delete_queue_once(32).await;
    assert_eq!((reclaimed, failed), (1, 0));
    assert!(
        !r2_state
            .objects
            .lock()
            .await
            .contains_key(&format!("getrich-storage/{lost_key}"))
    );

    // Gmail body-only repair no longer calls the obsolete provider-specific function.
    let archive = getrich_db::mail_archive::MailArchiveStore::new(app_pool.clone());
    use getrich_db::mail_archive::MailArchiveBodyFill;
    let grant = format!("gmail:{email}");
    let scope = (ws, acct, new_gen, "r2-test-client", grant.as_str());
    let outcome = archive
        .write_message_body_only(
            scope,
            "gmail-thr-r2-1",
            ext_msg_id,
            Utc::now(),
            None,
            "<p>repaired</p>",
        )
        .await
        .unwrap();
    assert_eq!(outcome, MailArchiveBodyFill::Available);
    let repaired = archive
        .read_message(
            "r2-test-client",
            "google",
            &grant,
            "gmail-thr-r2-1",
            ext_msg_id,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(repaired["body"], "<p>repaired</p>");
    assert_eq!(repaired["localId"], msg_id.to_string());
    let stale = archive
        .write_message_body_only(
            (ws, acct, init_gen, "r2-test-client", grant.as_str()),
            "gmail-thr-r2-1",
            ext_msg_id,
            Utc::now(),
            None,
            "stale",
        )
        .await
        .unwrap();
    assert_eq!(stale, MailArchiveBodyFill::Protected);
    let repeated = archive
        .write_message_body_only(
            scope,
            "gmail-thr-r2-1",
            ext_msg_id,
            Utc::now(),
            None,
            "overwrite",
        )
        .await
        .unwrap();
    assert_eq!(repeated, MailArchiveBodyFill::Available);
    assert_eq!(
        archive
            .read_message(
                "r2-test-client",
                "google",
                &grant,
                "gmail-thr-r2-1",
                ext_msg_id
            )
            .await
            .unwrap()
            .unwrap()["body"],
        "<p>repaired</p>"
    );
    // Permanent message tombstone releases its assets in the same DB transaction.
    sqlx::query("UPDATE facai.mail_messages SET deleted_at=now() WHERE id=$1")
        .bind(msg_id)
        .execute(&owner_pool)
        .await
        .unwrap();
    assert!(r2_cache.get_original(&key_new).await.is_none());
    let (reclaimed, failed) = r2_cache.drain_delete_queue_once(32).await;
    assert!(reclaimed >= 1);
    assert_eq!(failed, 0);
    assert_eq!(
        archive
            .write_message_body_only(
                scope,
                "gmail-thr-r2-1",
                ext_msg_id,
                Utc::now(),
                None,
                "late"
            )
            .await
            .unwrap(),
        MailArchiveBodyFill::Protected
    );
}
