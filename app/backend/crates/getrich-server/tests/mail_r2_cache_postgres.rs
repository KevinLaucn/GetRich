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
    let app_pool = PgPool::connect(&std::env::var("GETRICH_MAIL_R2_CACHE_TEST_DB_URL").unwrap())
        .await
        .unwrap();
    let owner_pool = PgPool::connect(&std::env::var("GETRICH_MAIL_R2_CACHE_OWNER_DB_URL").unwrap())
        .await
        .unwrap();

    // The real queue claim below is workspace-global. Fail early if someone
    // runs this with a shared fixture containing other test jobs.
    let queued: i64 =
        sqlx::query_scalar("SELECT count(*) FROM facai.background_jobs WHERE queue='mail_send'")
            .fetch_one(&app_pool)
            .await
            .unwrap();
    assert_eq!(
        queued, 0,
        "mail attachment lifecycle fixture must own the send queue"
    );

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

    // 2. Async backfill stores under the scope-bound short mail/cid path.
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
            stored_key.starts_with(&format!(
                "getrich-storage/mail/cid/{}/",
                getrich_server::mail_r2_cache::short_mailbox_id(acct)
            )),
            "unexpected object key: {stored_key}"
        );
    }

    let (asset, generation, object_key): (Uuid, Uuid, String) = sqlx::query_as(
        "SELECT asset_id,generation,object_key FROM facai.mail_asset_cache WHERE asset_id=$1",
    )
    .bind(ensured[0].1)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    assert_eq!(
        object_key,
        getrich_server::mail_r2_cache::build_mail_object_key(
            getrich_server::mail_r2_cache::MailObjectKind::Cid,
            ws,
            acct,
            asset,
            generation,
            false
        )
    );
    let wrong_scope: bool =
        sqlx::query_scalar("SELECT facai.is_mail_r2_short_owned_key($1,$2,$3,$4,$5)")
            .bind(Uuid::new_v4())
            .bind(acct)
            .bind(asset)
            .bind(generation)
            .bind(&object_key)
            .fetch_one(&owner_pool)
            .await
            .unwrap();
    assert!(!wrong_scope);
    let collision: bool = sqlx::query_scalar("SELECT facai.reserve_mail_r2_upload($1,$2,$3,$4,$5)")
        .bind(ws)
        .bind(acct)
        .bind(asset)
        .bind(generation)
        .bind(&object_key)
        .fetch_one(&app_pool)
        .await
        .unwrap();
    assert!(
        !collision,
        "cannot reserve a key already held by an existing pointer"
    );
    let queued: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM facai.mail_r2_delete_queue WHERE object_key=$1)",
    )
    .bind(&object_key)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    assert!(
        !queued,
        "collision must not queue an active object for deletion"
    );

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
    let lost_key = getrich_server::mail_r2_cache::build_mail_object_key(
        getrich_server::mail_r2_cache::MailObjectKind::Cid,
        ws,
        acct,
        race_asset_id,
        lost_generation,
        false,
    );
    let old_key = format!("mail/cid/{ws}/{acct}/{race_asset_id}/{lost_generation}");
    let legacy_reserved =
        sqlx::query_scalar::<_, bool>("SELECT facai.reserve_mail_r2_upload($1,$2,$3,$4,$5)")
            .bind(ws)
            .bind(acct)
            .bind(race_asset_id)
            .bind(lost_generation)
            .bind(&old_key)
            .fetch_one(&app_pool)
            .await
            .unwrap();
    assert!(
        !legacy_reserved,
        "legacy object keys can only be cleaned up"
    );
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

    // 10. 0151 Durable staged draft attachments: 18,000,000-byte boundary, concurrent 10MB race,
    // idempotent client_upload_key vs intentional duplicate, cross-scope isolation, exact MIME size, and release.
    let draft_id = Uuid::new_v4();
    // Reproducible, substantially incompressible bytes; repeated ASCII would
    // hide PostgreSQL TOAST/WAL costs by compressing 18 MB to a tiny page set.
    let mut rng = 0x4d59_5df4_d0f3_3173_u64;
    let mut pseudo_random_bytes = |size| -> Vec<u8> {
        (0..size)
            .map(|_| {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                rng as u8
            })
            .collect()
    };
    let part_a = pseudo_random_bytes(10_000_000);
    let part_b = pseudo_random_bytes(8_000_000);
    let sha_a = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(&part_a))
    };
    let sha_b = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(&part_b))
    };
    type StageOut = (Uuid, String, String, Option<String>, i64, String, i64);
    let stage_start = std::time::Instant::now();
    let wal_before: String = sqlx::query_scalar("SELECT pg_current_wal_insert_lsn()::text")
        .fetch_one(&owner_pool)
        .await
        .unwrap();
    let table_before: i64 =
        sqlx::query_scalar("SELECT pg_table_size('facai.mail_staged_attachments')")
            .fetch_one(&owner_pool)
            .await
            .unwrap();
    let staged_a: StageOut = sqlx::query_as(
        "SELECT id, filename, content_type, content_id, byte_size, sha256, auth_generation
         FROM facai.stage_mail_draft_attachment($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    .bind(draft_id)
    .bind("key-a")
    .bind("large-a.bin")
    .bind("application/octet-stream")
    .bind(Option::<String>::None)
    .bind(part_a.len() as i64)
    .bind(&sha_a)
    .bind(&part_a)
    .fetch_one(&app_pool)
    .await
    .unwrap();
    // Idempotent retry with same client_upload_key returns the same row.
    let staged_a_retry: StageOut = sqlx::query_as(
        "SELECT id, filename, content_type, content_id, byte_size, sha256, auth_generation
         FROM facai.stage_mail_draft_attachment($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    .bind(draft_id)
    .bind("key-a")
    .bind("large-a.bin")
    .bind("application/octet-stream")
    .bind(Option::<String>::None)
    .bind(part_a.len() as i64)
    .bind(&sha_a)
    .bind(&part_a)
    .fetch_one(&app_pool)
    .await
    .unwrap();
    assert_eq!(staged_a.0, staged_a_retry.0);

    let staged_b: StageOut = sqlx::query_as(
        "SELECT id, filename, content_type, content_id, byte_size, sha256, auth_generation
         FROM facai.stage_mail_draft_attachment($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    .bind(draft_id)
    .bind("key-b")
    .bind("large-b.bin")
    .bind("application/octet-stream")
    .bind(Option::<String>::None)
    .bind(part_b.len() as i64)
    .bind(&sha_b)
    .bind(&part_b)
    .fetch_one(&app_pool)
    .await
    .unwrap();
    assert_eq!(staged_a.4 + staged_b.4, 18_000_000);
    let elapsed = stage_start.elapsed();
    let wal_bytes: i64 = sqlx::query_scalar(
        "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1::pg_lsn)::bigint",
    )
    .bind(&wal_before)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    let table_after: i64 =
        sqlx::query_scalar("SELECT pg_table_size('facai.mail_staged_attachments')")
            .fetch_one(&owner_pool)
            .await
            .unwrap();
    let stored: i64 = sqlx::query_scalar("SELECT sum(pg_column_size(content_bytes))::bigint FROM facai.mail_staged_attachments WHERE draft_local_id=$1")
        .bind(draft_id).fetch_one(&owner_pool).await.unwrap();
    assert!(
        stored >= 17_000_000,
        "perf fixture must not be highly compressible"
    );
    eprintln!(
        "18MB isolated stage (includes idempotent 10MB retry): wall_ms={} wal_bytes={} heap_plus_toast_growth={} stored_bytes={}",
        elapsed.as_millis(),
        wal_bytes,
        table_after - table_before,
        stored
    );

    // 18,000,001 bytes total must be rejected with mail_size_limit.
    let over_res: Result<(Uuid,), sqlx::Error> = sqlx::query_as(
        "SELECT id FROM facai.stage_mail_draft_attachment($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    .bind(draft_id)
    .bind("key-over")
    .bind("one-byte.bin")
    .bind("application/octet-stream")
    .bind(Option::<String>::None)
    .bind(1_i64)
    .bind("0000000000000000000000000000000000000000000000000000000000000000")
    .bind(vec![0x01u8])
    .fetch_one(&app_pool)
    .await;
    assert!(over_res.is_err());

    // Failed send preparation is disposable, selected files are not. A retry
    // with a changed screenshot must not retain its old byte budget, and a
    // delayed forwarded-part response must not cross a preparation generation.
    let prep_draft = Uuid::new_v4();
    let prep_owner = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let begin = |key: Uuid, finish: bool, owner: &'static str| {
        let pool = app_pool.clone();
        async move {
            sqlx::query_scalar::<_, bool>(
                "SELECT facai.prepare_mail_draft_attachments($1,$2,$3,$4,$5,$6,$7)",
            )
            .bind(ws)
            .bind(acct)
            .bind(i64::from(new_gen))
            .bind(owner)
            .bind(prep_draft)
            .bind(key)
            .bind(finish)
            .fetch_one(&pool)
            .await
        }
    };
    let add = |key: String, bytes: Vec<u8>, cid: Option<String>| {
        let pool = app_pool.clone();
        async move {
            use sha2::{Digest, Sha256};
            let hash = hex::encode(Sha256::digest(&bytes));
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM facai.stage_mail_draft_attachment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
            ).bind(ws).bind(acct).bind(i64::from(new_gen)).bind(prep_owner).bind(prep_draft)
              .bind(key).bind("fixture.bin").bind("application/octet-stream").bind(cid)
              .bind(bytes.len() as i64).bind(hash).bind(bytes).fetch_one(&pool).await
        }
    };
    let selected = add("selected-file".into(), part_a.clone(), None)
        .await
        .unwrap();
    let first_key = Uuid::new_v4();
    let next_key = Uuid::new_v4();
    assert!(begin(first_key, false, prep_owner).await.unwrap());
    let first_generated = add(
        format!("prep:{first_key}:0"),
        part_b.clone(),
        Some("first@fixture".into()),
    )
    .await
    .unwrap();
    // A regular upload must include generated CID/forward parts in the same
    // live budget even when it arrives after the preparation's upload.
    let mixed_over = add("regular-after-cid".into(), vec![0x55], None)
        .await
        .unwrap_err();
    assert!(mixed_over.to_string().contains("mail_size_limit"));
    // Same begin is idempotent; old generated parts remain until the new attempt.
    assert!(begin(first_key, false, prep_owner).await.unwrap());
    assert_eq!(
        add(
            format!("prep:{first_key}:0"),
            part_b.clone(),
            Some("first@fixture".into())
        )
        .await
        .unwrap(),
        first_generated
    );
    assert!(begin(next_key, false, prep_owner).await.unwrap());
    // Stale close cannot erase a newer attempt; stale provider response is rejected.
    assert!(!begin(first_key, true, prep_owner).await.unwrap());
    let late = add(format!("prep:{first_key}:1"), vec![1], None)
        .await
        .unwrap_err();
    assert!(
        late.to_string()
            .contains("staged_attachment_preparation_changed")
    );
    let changed = add(
        format!("prep:{next_key}:0"),
        part_b.clone(),
        Some("changed@fixture".into()),
    )
    .await
    .unwrap();
    assert_ne!(changed, first_generated);
    let list = || {
        let pool = app_pool.clone();
        async move {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM facai.list_mail_draft_staged_attachments($1,$2,$3,$4,$5)",
            )
            .bind(ws)
            .bind(acct)
            .bind(i64::from(new_gen))
            .bind(prep_owner)
            .bind(prep_draft)
            .fetch_all(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(list().await, vec![selected, changed]);
    assert!(
        !begin(
            next_key,
            true,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        )
        .await
        .unwrap()
    );
    assert_eq!(list().await, vec![selected, changed]);
    assert!(begin(next_key, true, prep_owner).await.unwrap());
    assert_eq!(list().await, vec![selected]);
    assert!(
        add(format!("prep:{next_key}:1"), vec![1], None)
            .await
            .is_err()
    );

    let revoke = |key: &'static str| {
        let pool = app_pool.clone();
        async move {
            sqlx::query_scalar::<_, bool>(
                "SELECT facai.revoke_mail_draft_attachment_key($1,$2,$3,$4,$5,$6)",
            )
            .bind(ws)
            .bind(acct)
            .bind(i64::from(new_gen))
            .bind(prep_owner)
            .bind(prep_draft)
            .bind(key)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    // Intentional remove wins both before and after an upload commit.
    assert!(revoke("attachment-removed-before").await);
    assert!(
        add("attachment-removed-before".into(), vec![1], None)
            .await
            .unwrap_err()
            .to_string()
            .contains("staged_attachment_removed")
    );
    let removed = add("attachment-removed-after".into(), vec![2], None)
        .await
        .unwrap();
    assert!(list().await.contains(&removed));
    assert!(revoke("attachment-removed-after").await);
    assert_eq!(list().await, vec![selected]);
    assert!(
        add("attachment-removed-after".into(), vec![2], None)
            .await
            .is_err()
    );

    // Exact 18,000,000-byte MIME & Gmail Base64URL boundary verification.
    let mime_spec = getrich_integrations::gmail::mime::OutboundMimeSpec {
        from_email: email.to_string(),
        from_name: Some("Fixture".to_string()),
        to: vec![(None, "to@example.test".to_string())],
        cc: vec![],
        bcc: vec![],
        reply_to: None,
        subject: "18MB boundary".to_string(),
        body_html: "<p>body</p>".to_string(),
        body_text: None,
        rfc_message_id: format!("{}@getrich.mail", Uuid::new_v4()),
        in_reply_to: None,
        references: None,
        attachments: vec![
            getrich_integrations::gmail::mime::OutboundAttachment {
                filename: "large-a.bin".to_string(),
                content_type: "application/octet-stream".to_string(),
                bytes: part_a.clone(),
                content_id: None,
                is_inline: false,
            },
            getrich_integrations::gmail::mime::OutboundAttachment {
                filename: "large-b.bin".to_string(),
                content_type: "application/octet-stream".to_string(),
                bytes: part_b.clone(),
                content_id: None,
                is_inline: false,
            },
        ],
    };
    let mime_start = std::time::Instant::now();
    let (raw_mime, raw_mime_b64) =
        getrich_integrations::gmail::mime::build_outbound_mime(&mime_spec).unwrap();
    eprintln!(
        "18MB isolated MIME: wall_ms={} mime_bytes={} gmail_b64_bytes={}",
        mime_start.elapsed().as_millis(),
        raw_mime.len(),
        raw_mime_b64.len()
    );
    assert!(raw_mime.len() <= getrich_core::contracts::MAIL_SEND_MAX_MIME_BYTES);
    assert!(raw_mime_b64.len() <= getrich_core::contracts::MAIL_SEND_MAX_GMAIL_RAW_B64_BYTES);

    // Real two-connection concurrent 10MB barrier: only one can succeed for a fresh draft.
    let race_draft_id = Uuid::new_v4();
    let pool_1 = app_pool.clone();
    let pool_2 = app_pool.clone();
    let part_1 = part_a.clone();
    let part_2 = part_a.clone();
    let sha_1 = sha_a.clone();
    let sha_2 = sha_a.clone();
    let (res_1, res_2) = tokio::join!(
        sqlx::query_as::<_, StageOut>(
            "SELECT id, filename, content_type, content_id, byte_size, sha256, auth_generation
             FROM facai.stage_mail_draft_attachment($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
        )
        .bind(ws)
        .bind(acct)
        .bind(i64::from(new_gen))
        .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        .bind(race_draft_id)
        .bind("concurrent-1")
        .bind("dup.bin")
        .bind("application/octet-stream")
        .bind(Option::<String>::None)
        .bind(part_1.len() as i64)
        .bind(&sha_1)
        .bind(&part_1)
        .fetch_one(&pool_1),
        sqlx::query_as::<_, StageOut>(
            "SELECT id, filename, content_type, content_id, byte_size, sha256, auth_generation
             FROM facai.stage_mail_draft_attachment($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
        )
        .bind(ws)
        .bind(acct)
        .bind(i64::from(new_gen))
        .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        .bind(race_draft_id)
        .bind("concurrent-2")
        .bind("dup.bin")
        .bind("application/octet-stream")
        .bind(Option::<String>::None)
        .bind(part_2.len() as i64)
        .bind(&sha_2)
        .bind(&part_2)
        .fetch_one(&pool_2)
    );
    assert_eq!(
        usize::from(res_1.is_ok()) + usize::from(res_2.is_ok()),
        1,
        "concurrent 10MB uploads must serialize so total never exceeds 18MB"
    );

    // Cross-owner_scope cannot list owner-1's staged attachments.
    let other_owner_list: Vec<(Uuid,)> = sqlx::query_as(
        "SELECT id FROM facai.list_mail_draft_staged_attachments($1, $2, $3, $4, $5)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
    .bind(draft_id)
    .fetch_all(&app_pool)
    .await
    .unwrap();
    assert!(other_owner_list.is_empty());

    // Read for send -> bind to authoritative job_id -> cancel/unbind restores draft -> re-bind -> confirmed-sent release.
    type ReadStagedRow = (Uuid, String, String, Option<String>, i64, String, Vec<u8>);
    let read_for_send: Vec<ReadStagedRow> = sqlx::query_as(
        "SELECT id, filename, content_type, content_id, byte_size, sha256, content_bytes
         FROM facai.read_mail_staged_attachments_for_send($1, $2, $3, $4, $5, $6)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    .bind(draft_id)
    .bind(vec![staged_a.0, staged_b.0])
    .fetch_all(&app_pool)
    .await
    .unwrap();
    assert_eq!(read_for_send.len(), 2);

    // Exercise the real transactional job queue, not synthetic unbind/release calls.
    use getrich_db::jobs::{
        BackgroundJobQueue, MailDraftSendSource, MailDraftStagedBinding, SYSTEM_WORKSPACE_ID,
    };
    let queue =
        BackgroundJobQueue::new(app_pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send").unwrap();
    let source = MailDraftSendSource {
        owner_scope: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
        app_id: "r2-test-client".into(),
        region: "fixture".into(),
        grant_ref: format!("gmail:{email}"),
        local_draft_id: draft_id,
        provider_draft_id: None,
        provider_revision: None,
    };
    let binding = MailDraftStagedBinding {
        workspace_id: ws,
        account_id: acct,
        auth_generation: i64::from(new_gen),
        staged_ids: vec![staged_a.0, staged_b.0],
    };
    let payload = serde_json::json!({"provider":"gmail", "owner_scope":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "accountUuid":acct,
        "account_id":format!("gmail:{email}"), "authGeneration":new_gen, "submissionPhase":"pending", "rawMimeB64": "fixture"});
    let enqueue = |key: &'static str, run_at, binding: &MailDraftStagedBinding| {
        let queue = queue.clone();
        let source = source.clone();
        let payload = payload.clone();
        let binding = binding.clone();
        async move {
            queue
                .enqueue_mail_from_draft_with_staged(
                    &source,
                    "mail/fixture",
                    key,
                    run_at,
                    &payload,
                    Some(&binding),
                )
                .await
        }
    };
    let read = || {
        let pool = app_pool.clone();
        let ids = binding.staged_ids.clone();
        async move {
            sqlx::query_as::<_, (Uuid,)>(
                "SELECT id FROM facai.read_mail_staged_attachments_for_send($1,$2,$3,$4,$5,$6)",
            )
            .bind(ws)
            .bind(acct)
            .bind(i64::from(new_gen))
            .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
            .bind(draft_id)
            .bind(ids)
            .fetch_all(&pool)
            .await
            .unwrap()
        }
    };
    // Binding failure must roll back BOTH the new job and its claim.
    let mut bad = binding.clone();
    bad.staged_ids[0] = Uuid::new_v4();
    assert!(enqueue("stage-invalid", Utc::now(), &bad).await.is_err());
    assert!(
        queue
            .find_mail_send(None, Some("stage-invalid"))
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(read().await.len(), 2);
    let cancelled = enqueue(
        "stage-cancel",
        Utc::now() + chrono::Duration::minutes(1),
        &binding,
    )
    .await
    .unwrap()
    .unwrap()
    .job;
    assert!(
        read().await.is_empty(),
        "job admission atomically binds attachments"
    );
    let blocked: i32 =
        sqlx::query_scalar("SELECT facai.discard_mail_draft_staged_attachments($1,$2,$3,$4,$5)")
            .bind(ws)
            .bind(acct)
            .bind(i64::from(new_gen))
            .bind(&source.owner_scope)
            .bind(draft_id)
            .fetch_one(&app_pool)
            .await
            .unwrap();
    assert_eq!(blocked, -1, "bound send must keep durable discard pending");
    assert!(
        queue
            .cancel_unsent_mail(cancelled.id)
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(
        read().await.len(),
        2,
        "cancel transaction restores attachment references"
    );

    let failed = enqueue(
        "stage-fail",
        Utc::now() - chrono::Duration::seconds(1),
        &binding,
    )
    .await
    .unwrap()
    .unwrap()
    .job;
    let claimed = queue.claim_mail_send(60_000).await.unwrap().unwrap();
    assert_eq!(claimed.id, failed.id);
    let lease = claimed.lease_token.unwrap();
    // Stale worker cannot unbind; a retry is not terminal failure either.
    assert!(
        queue
            .finish(
                failed.id,
                Uuid::new_v4(),
                "failed",
                Some("provider_auth"),
                None
            )
            .await
            .unwrap()
            .is_none()
    );
    assert!(read().await.is_empty());
    let retry = queue
        .finish(
            failed.id,
            lease,
            "failed",
            Some("provider_rate_limited"),
            Some(Utc::now() - chrono::Duration::seconds(1)),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(retry.status, "pending");
    assert!(read().await.is_empty());
    let claimed = queue.claim_mail_send(60_000).await.unwrap().unwrap();
    let failed_result = queue
        .finish(
            failed.id,
            claimed.lease_token.unwrap(),
            "failed",
            Some("provider_auth"),
            None,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failed_result.status, "failed");
    assert_eq!(
        read().await.len(),
        2,
        "definite pre-submission failure restores original attachments"
    );

    let uncertain = enqueue(
        "stage-uncertain",
        Utc::now() - chrono::Duration::seconds(1),
        &binding,
    )
    .await
    .unwrap()
    .unwrap()
    .job;
    let claimed = queue.claim_mail_send(60_000).await.unwrap().unwrap();
    assert_eq!(claimed.id, uncertain.id);
    let lease = claimed.lease_token.unwrap();
    assert!(
        queue
            .begin_mail_submission(uncertain.id, lease, true)
            .await
            .unwrap()
    );
    let blocked = queue
        .finish(
            uncertain.id,
            lease,
            "failed",
            Some("transport_timeout"),
            None,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        blocked.status, "blocked",
        "uncertain result must not become retryable failure"
    );
    assert!(
        read().await.is_empty(),
        "blocked send keeps attachments bound"
    );
    let bound_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.mail_staged_attachments WHERE bound_send_job_id=$1",
    )
    .bind(uncertain.id)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    assert_eq!(bound_count, 2);
    // Fixture-only injection of authoritative SENT evidence after reconciliation.
    sqlx::query("UPDATE facai.background_jobs SET status='succeeded', payload=payload || jsonb_build_object('sent_copy_confirmed_at', clock_timestamp()) WHERE id=$1")
        .bind(uncertain.id).execute(&app_pool).await.unwrap();
    let remaining: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.mail_staged_attachments WHERE draft_local_id=$1",
    )
    .bind(draft_id)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    assert_eq!(
        remaining, 0,
        "positive SENT confirmation releases staged originals"
    );

    // Preparation cleanup must not delete bound generated bytes even if the
    // client lost the send acknowledgement and another tab starts preparation.
    let bound_key = Uuid::new_v4();
    assert!(begin(bound_key, false, prep_owner).await.unwrap());
    let generated = add(
        format!("prep:{bound_key}:0"),
        part_b.clone(),
        Some("bound@fixture".into()),
    )
    .await
    .unwrap();
    let mut prep_source = source.clone();
    prep_source.local_draft_id = prep_draft;
    prep_source.provider_draft_id = None;
    let prep_binding = MailDraftStagedBinding {
        workspace_id: ws,
        account_id: acct,
        auth_generation: i64::from(new_gen),
        staged_ids: vec![selected, generated],
    };
    let prep_job = queue
        .enqueue_mail_from_draft_with_staged(
            &prep_source,
            "mail/prep-fixture",
            "prep-bound",
            Utc::now() + chrono::Duration::minutes(1),
            &payload,
            Some(&prep_binding),
        )
        .await
        .unwrap()
        .unwrap()
        .job;
    let replacement_key = Uuid::new_v4();
    assert!(begin(replacement_key, false, prep_owner).await.unwrap());
    assert!(begin(replacement_key, true, prep_owner).await.unwrap());
    let bound: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.mail_staged_attachments WHERE bound_send_job_id=$1",
    )
    .bind(prep_job.id)
    .fetch_one(&owner_pool)
    .await
    .unwrap();
    assert_eq!(bound, 2);
    assert!(
        !revoke("selected-file").await,
        "cannot revoke a bound send's original"
    );
    assert!(
        queue
            .cancel_unsent_mail(prep_job.id)
            .await
            .unwrap()
            .is_some()
    );
    let retry_key = Uuid::new_v4();
    assert!(begin(retry_key, false, prep_owner).await.unwrap());
    assert_eq!(
        list().await,
        vec![selected],
        "cancel restores selected, retry discards only regenerated parts"
    );
    assert!(begin(retry_key, true, prep_owner).await.unwrap());
    let removed_all: i32 =
        sqlx::query_scalar("SELECT facai.discard_mail_draft_staged_attachments($1,$2,$3,$4,$5)")
            .bind(ws)
            .bind(acct)
            .bind(i64::from(new_gen))
            .bind(prep_owner)
            .bind(prep_draft)
            .fetch_one(&app_pool)
            .await
            .unwrap();
    assert_eq!(removed_all, 1);
    assert!(list().await.is_empty());
    assert!(!begin(Uuid::new_v4(), false, prep_owner).await.unwrap());
    assert!(
        add("attachment-late-after-discard".into(), vec![3], None)
            .await
            .is_err()
    );

    // Discard cleans up race_draft_id's remaining 10MB row.
    let discarded: i32 = sqlx::query_scalar(
        "SELECT facai.discard_mail_draft_staged_attachments($1, $2, $3, $4, $5)",
    )
    .bind(ws)
    .bind(acct)
    .bind(i64::from(new_gen))
    .bind("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    .bind(race_draft_id)
    .fetch_one(&app_pool)
    .await
    .unwrap();
    assert_eq!(discarded, 1);

    // Retired authorization data and stale generated preparation can be
    // reclaimed; current-generation offline originals and bound uncertain
    // sends are protected regardless of their age.
    let garbage_draft = Uuid::new_v4();
    let garbage_preparation = Uuid::new_v4();
    let owner_scope = prep_owner;
    let old_generation = i64::from(new_gen) - 1;
    sqlx::query("INSERT INTO facai.mail_staged_attachment_preparations (workspace_id,account_id,auth_generation,owner_scope,draft_local_id,preparation_key,updated_at) VALUES ($1,$2,$3,$4,$5,$6,now()-interval '2 days')")
        .bind(ws).bind(acct).bind(i64::from(new_gen)).bind(owner_scope).bind(garbage_draft).bind(garbage_preparation)
        .execute(&owner_pool).await.unwrap();
    let current_original = Uuid::new_v4();
    let retired_original = Uuid::new_v4();
    let bound_original = Uuid::new_v4();
    let generated = Uuid::new_v4();
    for (id, generation, key, bound) in [
        (
            current_original,
            i64::from(new_gen),
            "selected-current".to_string(),
            None,
        ),
        (
            retired_original,
            old_generation,
            "selected-stale".to_string(),
            None,
        ),
        (
            bound_original,
            old_generation,
            "selected-bound".to_string(),
            Some(Uuid::new_v4()),
        ),
        (
            generated,
            i64::from(new_gen),
            format!("prep:{garbage_preparation}:0"),
            None,
        ),
    ] {
        sqlx::query("INSERT INTO facai.mail_staged_attachments (id,workspace_id,account_id,auth_generation,owner_scope,draft_local_id,client_upload_key,filename,byte_size,sha256,content_bytes,bound_send_job_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'old.bin',1,$8,$9,$10,now()-interval '180 days',now()-interval '180 days')")
            .bind(id).bind(ws).bind(acct).bind(generation).bind(owner_scope).bind(garbage_draft)
            .bind(key).bind("0".repeat(64)).bind(vec![1_u8]).bind(bound)
            .execute(&owner_pool).await.unwrap();
    }
    assert!(
        sqlx::query_scalar::<_, i32>("SELECT facai.prune_mail_staging_garbage(100)")
            .fetch_one(&app_pool)
            .await
            .is_err()
    );
    let mut maintenance = owner_pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE getrich_mail_sync")
        .execute(&mut *maintenance)
        .await
        .unwrap();
    let removed = sqlx::query_scalar::<_, i32>("SELECT facai.prune_mail_staging_garbage(100)")
        .fetch_one(&mut *maintenance)
        .await
        .unwrap();
    assert!(removed >= 3);
    maintenance.commit().await.unwrap();
    let live_ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM facai.mail_staged_attachments WHERE draft_local_id=$1")
            .bind(garbage_draft)
            .fetch_all(&owner_pool)
            .await
            .unwrap();
    assert_eq!(live_ids.len(), 2);
    assert!(live_ids.contains(&current_original));
    assert!(live_ids.contains(&bound_original));
}
