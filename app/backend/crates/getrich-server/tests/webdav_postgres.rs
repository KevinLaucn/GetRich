use getrich_core::webdav_contracts::{
    WebDavActivityOutcome, WebDavCredentialStatus, WebDavPermission,
};
use getrich_db::pool::open_url_pool;
use getrich_db::webdav::{NewWebDavActivity, WebDavAuthOutcome, WebDavStore};

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn webdav_postgres_migration_settings_credentials_and_activity_logs() {
    let db_url = std::env::var("GETRICH_WEBDAV_TEST_DB_URL")
        .or_else(|_| std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL"))
        .expect("GETRICH_WEBDAV_TEST_DB_URL or GETRICH_PROVIDER_SETTINGS_TEST_DB_URL must be set");
    let pool = open_url_pool(&db_url, 5).await.expect("open fixture pool");
    let store = WebDavStore::new(pool.clone());

    // 1. Default settings start disabled with empty revision and 1 GiB default quota.
    let initial = store.read_settings().await.expect("read initial settings");
    assert!(!initial.enabled);
    assert!(initial.revision.is_none());
    assert_eq!(initial.active_credential_count, 0);

    // 2. CAS write enables WebDAV and detects stale revision conflicts.
    let rev1 = store
        .write_settings(initial.revision, true, "admin@example.test")
        .await
        .expect("insert initial settings")
        .expect("revision returned on insert");
    let stale_attempt = store
        .write_settings(None, false, "admin@example.test")
        .await
        .expect("stale CAS write completes");
    assert!(stale_attempt.is_none(), "stale revision must conflict");

    // 3. Create app credential and verify password_verifier is hashed (never plaintext).
    let (cred, app_password) = store
        .create_credential(
            "admin@example.test",
            "Tampermonkey",
            None,
            "/Tampermonkey",
            WebDavPermission::Readwrite,
        )
        .await
        .expect("create webdav credential");
    assert_eq!(cred.root_path, "/Tampermonkey");
    assert_eq!(cred.permission, WebDavPermission::Readwrite);
    assert_eq!(cred.status, WebDavCredentialStatus::Active);
    assert_eq!(cred.generation, 1);

    let stored_verifier: String =
        sqlx::query_scalar("SELECT password_verifier FROM facai.webdav_credentials WHERE id = $1")
            .bind(cred.id)
            .fetch_one(&pool)
            .await
            .expect("query stored verifier");
    assert!(stored_verifier.starts_with("v1:"));
    assert!(!stored_verifier.contains(&app_password));

    // 4. Authenticate succeeds when enabled and rejects wrong password.
    match store
        .authenticate_basic(&cred.username, &app_password)
        .await
        .expect("authenticate valid")
    {
        WebDavAuthOutcome::Authenticated(auth) => {
            assert_eq!(auth.id, cred.id);
            assert_eq!(auth.root_path, "/Tampermonkey");
            assert_eq!(auth.generation, 1);
        }
        other => panic!("expected Authenticated, got {other:?}"),
    }
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, "wrong-password-123")
            .await
            .expect("authenticate invalid"),
        WebDavAuthOutcome::InvalidCredentials { .. }
    ));

    // 5. Disabling WebDAV blocks DAV auth while preserving credentials; re-enabling restores auth.
    let rev2 = store
        .write_settings(Some(rev1), false, "admin@example.test")
        .await
        .expect("disable webdav")
        .expect("revision updated");
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &app_password)
            .await
            .expect("authenticate while disabled"),
        WebDavAuthOutcome::ServiceDisabled { .. }
    ));

    let _rev3 = store
        .write_settings(Some(rev2), true, "admin@example.test")
        .await
        .expect("re-enable webdav")
        .expect("revision updated");
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &app_password)
            .await
            .expect("authenticate after re-enable"),
        WebDavAuthOutcome::Authenticated(_)
    ));

    // 6. Reset password bumps generation and invalidates old password immediately.
    let (reset_cred, new_password) = store
        .reset_credential_password(cred.id)
        .await
        .expect("reset password");
    assert_eq!(reset_cred.generation, 2);
    assert_ne!(new_password, app_password);
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &app_password)
            .await
            .expect("old password rejected"),
        WebDavAuthOutcome::InvalidCredentials { .. }
    ));
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &new_password)
            .await
            .expect("new password accepted"),
        WebDavAuthOutcome::Authenticated(_)
    ));

    // 7. Record activity, verify cursor pagination, and run retention prune function.
    for i in 0..3 {
        store
            .record_activity(NewWebDavActivity {
                workspace_id: initial.workspace_id,
                credential_id: Some(cred.id),
                app_name: &cred.app_name,
                method: "PUT",
                request_path: &format!("/Tampermonkey/script-{i}.json"),
                status_code: 201,
                outcome: WebDavActivityOutcome::Succeeded,
                error_summary: None,
                byte_size: Some(256),
            })
            .await;
    }
    let page1 = store
        .list_activities(Some(2), None)
        .await
        .expect("list activity page 1");
    assert_eq!(page1.items.len(), 2);
    assert!(page1.has_more);
    let cursor = page1
        .next_cursor
        .as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .expect("numeric next_cursor");
    let page2 = store
        .list_activities(Some(2), Some(cursor))
        .await
        .expect("list activity page 2");
    assert_eq!(page2.items.len(), 1);
    assert!(!page2.has_more);

    sqlx::query("SELECT facai.prune_webdav_activity_logs($1)")
        .bind(initial.workspace_id)
        .execute(&pool)
        .await
        .expect("invoke prune_webdav_activity_logs");
    let after_prune = store
        .list_activities(Some(10), None)
        .await
        .expect("list activities after prune");
    assert_eq!(after_prune.items.len(), 3);

    // 8. Revoking credential takes effect immediately.
    let revoked = store
        .revoke_credential(cred.id)
        .await
        .expect("revoke credential");
    assert_eq!(revoked.status, WebDavCredentialStatus::Revoked);
    assert!(matches!(
        store
            .authenticate_basic(&cred.username, &new_password)
            .await
            .expect("revoked password rejected"),
        WebDavAuthOutcome::InvalidCredentials { .. }
    ));
}
