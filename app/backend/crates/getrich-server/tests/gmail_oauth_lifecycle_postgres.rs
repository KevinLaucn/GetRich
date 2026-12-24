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
