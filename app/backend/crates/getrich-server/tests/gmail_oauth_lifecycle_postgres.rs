use getrich_core::crypto::CredentialCrypto;
use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore};
use sqlx::postgres::PgPoolOptions;

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn stale_refresh_and_disconnect_cannot_revoke_or_resurrect_reauthorization() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("FACAI_TEST_DB_URL"))
        .expect("isolated postgres test database URL");
    let pool = PgPoolOptions::new()
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE getrich_mail_app")
                    .execute(conn)
                    .await?;
                Ok(())
            })
        })
        .connect(&db_url)
        .await
        .expect("connect test pg");
    let crypto = CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        .expect("crypto");
    let store = PostgresGmailStore::new(pool.clone(), crypto);
    let client_id = "lifecycle-fixture";
    let email = format!("oauth-lifecycle-{}@example.test", uuid::Uuid::new_v4());
    let grant = format!("gmail:{email}");
    let sub = format!("sub-{email}");
    let tokens = GmailOAuthTokens {
        access_token: "fixture-access".to_string(),
        refresh_token: "fixture-refresh".to_string(),
        expires_at_ms: 0,
        scopes: vec!["https://www.googleapis.com/auth/gmail.modify".to_string()],
        token_type: "Bearer".to_string(),
    };
    let (ws, acct) = store
        .upsert_account_with_tokens(client_id, &grant, &email, Some(&sub), None, &tokens)
        .await
        .unwrap();
    let stale = store.read_credentials(ws, acct).await.unwrap().unwrap();
    let lease = uuid::Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, lease, 120)
            .await
            .unwrap()
    );
    let old_watch = store
        .get_sync_state(ws, acct)
        .await
        .unwrap()
        .unwrap()
        .watch_generation;
    assert!(
        store
            .mark_auth_revoked_guarded(
                ws,
                acct,
                stale.token_version,
                stale.auth_generation,
                stale.oauth_client_id.as_deref(),
                "revoked",
                "refresh_revoked"
            )
            .await
            .unwrap()
    );
    let revoked = store.read_credentials(ws, acct).await.unwrap().unwrap();
    assert_eq!(revoked.auth_state, "revoked");
    let revoked_sync = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert_eq!(revoked_sync.sync_status, "auth_blocked");
    assert_eq!(revoked_sync.sync_lease_token, None);
    assert!(revoked_sync.watch_generation > old_watch);
    assert!(revoked.token_version > stale.token_version);
    assert!(
        !store
            .compare_and_swap_tokens_guarded(
                ws,
                acct,
                stale.token_version,
                stale.auth_generation,
                stale.oauth_client_id.as_deref(),
                &tokens
            )
            .await
            .unwrap()
    );
    assert!(
        !store
            .compare_and_swap_tokens_guarded(
                ws,
                acct,
                revoked.token_version,
                revoked.auth_generation,
                revoked.oauth_client_id.as_deref(),
                &tokens
            )
            .await
            .unwrap()
    );

    let (new_ws, new_acct) = store
        .upsert_account_with_tokens(client_id, &grant, &email, Some(&sub), None, &tokens)
        .await
        .unwrap();
    assert_eq!((ws, acct), (new_ws, new_acct));
    let fresh = store.read_credentials(ws, acct).await.unwrap().unwrap();
    assert_eq!(fresh.auth_state, "active");
    assert!(
        !store
            .mark_auth_revoked_guarded(
                ws,
                acct,
                stale.token_version,
                stale.auth_generation,
                stale.oauth_client_id.as_deref(),
                "revoked",
                "refresh_revoked"
            )
            .await
            .unwrap()
    );
    assert!(
        !store
            .disconnect_account_guarded(
                &grant,
                ws,
                acct,
                stale.auth_generation,
                Some(stale.token_version)
            )
            .await
            .unwrap()
    );
    assert!(store.read_credentials(ws, acct).await.unwrap().is_some());
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, uuid::Uuid::new_v4(), 120)
            .await
            .unwrap()
    );
    assert!(
        store
            .disconnect_account_guarded(
                &grant,
                ws,
                acct,
                fresh.auth_generation,
                Some(fresh.token_version)
            )
            .await
            .unwrap()
    );
    assert!(store.read_credentials(ws, acct).await.unwrap().is_none());
    assert_eq!(
        store
            .get_sync_state(ws, acct)
            .await
            .unwrap()
            .unwrap()
            .sync_lease_token,
        None
    );
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn oauth_intents_are_session_bound_and_preserve_working_mailbox_grants() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL")
        .or_else(|_| std::env::var("FACAI_TEST_DB_URL"))
        .expect("isolated postgres test database URL");
    let pool = PgPoolOptions::new()
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE getrich_mail_app")
                    .execute(conn)
                    .await?;
                Ok(())
            })
        })
        .connect(&db_url)
        .await
        .unwrap();
    let crypto = CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        .expect("fixture crypto");
    let store = PostgresGmailStore::new(pool.clone(), crypto);
    let client_id = "oauth-intent-fixture";
    let origin = "https://getrich.example.test";
    let email = format!("oauth-intent-{}@example.test", uuid::Uuid::new_v4());
    let grant = format!("gmail:{email}");
    let sub = format!("sub-{email}");
    let mut tokens = GmailOAuthTokens {
        access_token: "fixture-access".into(),
        refresh_token: "fixture-refresh".into(),
        expires_at_ms: 0,
        scopes: vec!["https://www.googleapis.com/auth/gmail.readonly".into()],
        token_type: "Bearer".into(),
    };

    let issue = |state: &'static str| {
        let store = store.clone();
        let email = email.clone();
        async move {
            let state = format!("{state}-{}", uuid::Uuid::new_v4());
            store
                .create_oauth_intent(
                    &state,
                    origin,
                    "admin-session-A",
                    client_id,
                    Some(&email),
                    "fixture-verifier",
                    None,
                    300,
                )
                .await
                .unwrap();
            state
        }
    };
    let encrypted_state = issue("encrypted-verifier").await;
    let sealed: String =
        sqlx::query_scalar("SELECT code_verifier FROM facai.gmail_consume_oauth_intent($1,$2,$3)")
            .bind(&encrypted_state)
            .bind(origin)
            .bind("admin-session-A")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(sealed.starts_with("v1."));
    assert!(!sealed.contains("fixture-verifier"));
    let first = issue("initial").await;
    assert!(
        store
            .consume_oauth_intent(&first, origin, "admin-session-B")
            .await
            .unwrap()
            .is_none()
    );
    let first = store
        .consume_oauth_intent(&first, origin, "admin-session-A")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first.code_verifier, "fixture-verifier");
    assert!(!format!("{first:?}").contains("fixture-verifier"));
    let (workspace, account) = store
        .commit_oauth_intent(&first, &grant, &email, &sub, None, &tokens)
        .await
        .unwrap();
    let saved = store
        .read_credentials(workspace, account)
        .await
        .unwrap()
        .unwrap();
    assert!(saved.tokens.can_read_mail());
    assert!(!saved.tokens.can_send_mail());

    let old_consent = issue("old-overlapping-consent").await;
    let upgrade = issue("newer-consent").await;
    let pending = store
        .consume_oauth_intent(&upgrade, origin, "admin-session-A")
        .await
        .unwrap()
        .unwrap();
    assert!(
        store
            .consume_oauth_intent(&upgrade, origin, "admin-session-A")
            .await
            .unwrap()
            .is_none()
    );
    tokens.scopes = vec!["https://www.googleapis.com/auth/gmail.modify".into()];
    store
        .commit_oauth_intent(&pending, &grant, &email, &sub, None, &tokens)
        .await
        .unwrap();
    let old = store
        .consume_oauth_intent(&old_consent, origin, "admin-session-A")
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(store.commit_oauth_intent(&old, &grant, &email, &sub, None, &tokens).await,
            Err(getrich_db::pool::DbError::InvalidInput(message)) if message == "stale_oauth_intent"
        )
    );

    let downgraded = issue("downgrade").await;
    let pending = store
        .consume_oauth_intent(&downgraded, origin, "admin-session-A")
        .await
        .unwrap()
        .unwrap();
    let before = store
        .read_credentials(workspace, account)
        .await
        .unwrap()
        .unwrap();
    tokens.scopes = vec!["https://www.googleapis.com/auth/gmail.readonly".into()];
    assert!(
        matches!(store.commit_oauth_intent(&pending, &grant, &email, &sub, None, &tokens).await,
            Err(getrich_db::pool::DbError::InvalidInput(message)) if message == "insufficient_scope"
        )
    );
    let after = store
        .read_credentials(workspace, account)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(before.token_version, after.token_version);
    assert!(after.tokens.can_send_mail());

    let unfinished = issue("before-disconnect").await;
    assert!(store.disconnect_account(&grant).await.unwrap());
    let pending = store
        .consume_oauth_intent(&unfinished, origin, "admin-session-A")
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(store.commit_oauth_intent(&pending, &grant, &email, &sub, None, &tokens).await,
            Err(getrich_db::pool::DbError::InvalidInput(message)) if message == "stale_oauth_intent"
        )
    );
    let fresh = issue("after-disconnect").await;
    let pending = store
        .consume_oauth_intent(&fresh, origin, "admin-session-A")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        store
            .commit_oauth_intent(&pending, &grant, &email, &sub, None, &tokens)
            .await
            .unwrap(),
        (workspace, account)
    );
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn targeted_sync_is_durable_scoped_and_acknowledges_only_its_own_request() {
    let db_url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated postgres");
    let pool = PgPoolOptions::new().connect(&db_url).await.unwrap();
    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let store = PostgresGmailStore::new(pool.clone(), crypto.clone());
    let tokens = GmailOAuthTokens {
        access_token: "fixture".into(),
        refresh_token: "fixture".into(),
        expires_at_ms: 0,
        scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
        token_type: "Bearer".into(),
    };
    let mut identities = Vec::new();
    for _ in 0..20 {
        let email = format!("targeted-{}@example.test", uuid::Uuid::new_v4());
        let (ws, acct) = store
            .upsert_account_with_tokens(
                "targeted-fixture",
                &format!("gmail:{email}"),
                &email,
                Some(&email),
                None,
                &tokens,
            )
            .await
            .unwrap();
        identities.push((ws, acct));
    }
    let (ws, acct) = identities[0];
    let generation = store
        .read_credentials(ws, acct)
        .await
        .unwrap()
        .unwrap()
        .auth_generation;
    assert!(
        !store
            .request_targeted_sync(ws, acct, generation + 1, false)
            .await
            .unwrap()
    );
    assert!(
        store
            .request_targeted_sync(ws, acct, generation, false)
            .await
            .unwrap()
    );
    let restarted = PostgresGmailStore::new(pool.clone(), crypto);
    let only_fixture_accounts = |accounts: Vec<getrich_db::gmail::StoredGmailAccount>| {
        accounts
            .into_iter()
            .filter(|a| identities.iter().any(|(_, id)| *id == a.account_id))
            .map(|a| a.account_id)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        only_fixture_accounts(restarted.list_due_sync_requests(&[]).await.unwrap()),
        vec![acct]
    );
    let lease = uuid::Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, lease, 120)
            .await
            .unwrap()
    );
    let first = store
        .get_sync_state(ws, acct)
        .await
        .unwrap()
        .unwrap()
        .sync_requested_at
        .unwrap();
    assert!(only_fixture_accounts(restarted.list_due_sync_requests(&[]).await.unwrap()).is_empty());
    // A click received while a task runs must remain pending after old acknowledgement.
    assert!(
        store
            .request_targeted_sync(ws, acct, generation, true)
            .await
            .unwrap()
    );
    let second = store.get_sync_state(ws, acct).await.unwrap().unwrap();
    assert!(second.manual_resync_requested);
    assert!(second.sync_requested_at.unwrap() > first);
    store
        .finish_targeted_sync(ws, acct, lease, first, true)
        .await
        .unwrap();
    store.release_sync_lease(ws, acct, lease).await.unwrap();
    assert_eq!(
        only_fixture_accounts(restarted.list_due_sync_requests(&[]).await.unwrap()),
        vec![acct]
    );
    assert!(
        only_fixture_accounts(restarted.list_due_sync_requests(&[acct]).await.unwrap()).is_empty()
    );
    let lease = uuid::Uuid::new_v4();
    assert!(
        store
            .try_acquire_sync_lease(ws, acct, lease, 120)
            .await
            .unwrap()
    );
    store
        .finish_targeted_sync(ws, acct, lease, second.sync_requested_at.unwrap(), true)
        .await
        .unwrap();
    store.release_sync_lease(ws, acct, lease).await.unwrap();
    assert!(only_fixture_accounts(restarted.list_due_sync_requests(&[]).await.unwrap()).is_empty());
    for (_, acct) in identities {
        // Discard test fixture ownership only; no real provider is involved.
        let account = store
            .list_accounts()
            .await
            .unwrap()
            .into_iter()
            .find(|a| a.account_id == acct)
            .unwrap();
        assert!(store.disconnect_account(&account.grant_id).await.unwrap());
    }
}

#[tokio::test]
#[ignore = "requires isolated Postgres via run-rust-postgres.sh"]
async fn gmail_submission_fence_rechecks_identity_after_preflight() {
    use getrich_db::jobs::{BackgroundJobQueue, GmailSubmissionFence, SYSTEM_WORKSPACE_ID};
    let url = std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").expect("isolated PostgreSQL");
    let pool = PgPoolOptions::new().connect(&url).await.unwrap();
    let store = PostgresGmailStore::new(
        pool.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let email = format!("fence-{}@example.test", uuid::Uuid::new_v4());
    let grant = format!("gmail:{email}");
    let app = "fence-fixture";
    let credentials = GmailOAuthTokens {
        access_token: "fixture".into(),
        refresh_token: "fixture".into(),
        expires_at_ms: 0,
        scopes: vec!["https://www.googleapis.com/auth/gmail.modify".into()],
        token_type: "Bearer".into(),
    };
    let (ws, acct) = store
        .upsert_account_with_tokens(app, &grant, &email, Some(&email), None, &credentials)
        .await
        .unwrap();
    let old = store
        .read_credentials(ws, acct)
        .await
        .unwrap()
        .unwrap()
        .auth_generation;
    let queue = BackgroundJobQueue::new(pool.clone(), SYSTEM_WORKSPACE_ID, "mail_send").unwrap();
    let job=queue.enqueue_with_payload("mail.send",&format!("gmail:{acct}"),&format!("fence:{acct}"),chrono::Utc::now(),6,Some(&serde_json::json!({
        "provider":"gmail","accountGrant":grant,"accountUuid":acct,"authGeneration":old,"app_id":app,"submissionPhase":"pending"
    }))).await.unwrap().job.id;
    let lease = uuid::Uuid::new_v4();
    sqlx::query("UPDATE facai.background_jobs SET status='running',mail_submission_started=false,lease_token=$2,lease_until=clock_timestamp()+interval '2 minutes' WHERE id=$1")
        .bind(job).bind(lease).execute(&pool).await.unwrap();
    let new_app = "fence-fixture-rebound";
    store
        .upsert_account_with_tokens(new_app, &grant, &email, Some(&email), None, &credentials)
        .await
        .unwrap();
    let now = store
        .read_credentials(ws, acct)
        .await
        .unwrap()
        .unwrap()
        .auth_generation;
    assert!(now > old);
    assert_eq!(
        queue
            .begin_gmail_submission(job, lease, ws, acct, old, &grant, app)
            .await
            .unwrap(),
        GmailSubmissionFence::IdentityChanged
    );
    let fence: bool =
        sqlx::query_scalar("SELECT mail_submission_started FROM facai.background_jobs WHERE id=$1")
            .bind(job)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!fence);
    // Even if a mistaken caller supplies the new generation, the immutable
    // queued intent is bound to the old generation and cannot be submitted.
    assert_eq!(
        queue
            .begin_gmail_submission(job, lease, ws, acct, now, &grant, new_app)
            .await
            .unwrap(),
        GmailSubmissionFence::NotAcquired
    );
    store.disconnect_account(&grant).await.unwrap();
}
