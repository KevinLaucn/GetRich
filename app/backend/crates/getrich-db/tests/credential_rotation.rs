//! Use only a separately provisioned, migrated isolated fixture. The rotation
//! tool must never be exercised with production credentials or an active app.
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_core::crypto::{
    CredentialCrypto, EncryptionContext, legacy_visitor_signing_key_encoded,
};
use getrich_core::webdav_contracts::{WebDavPermission, hash_webdav_app_password};
use getrich_db::{
    credential_rotation::{RotationError, RotationMode, rotate_credentials, validate_runtime_keys},
    pool::open_url_pool,
    webdav::WebDavStore,
};
use sqlx::{Connection, PgConnection};
use uuid::Uuid;

fn context<'a>(purpose: &'a str, workspace: &'a str, record: &'a str) -> EncryptionContext<'a> {
    EncryptionContext {
        purpose,
        workspace_id: workspace,
        record_id: record,
    }
}

async fn webdav_state(owner: &mut PgConnection, id: Uuid) -> (i32, String, Option<String>) {
    sqlx::query_as(
        "SELECT generation, password_verifier, encrypted_app_password
         FROM facai.webdav_credentials WHERE id = $1",
    )
    .bind(id)
    .fetch_one(owner)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "requires dedicated migrated GETRICH_CREDENTIAL_ROTATION_OWNER_DB_URL fixture"]
async fn credential_cutover_retains_all_scopes_and_reverses_without_restoring_database() {
    let owner_url =
        std::env::var("GETRICH_CREDENTIAL_ROTATION_OWNER_DB_URL").expect("dedicated owner fixture");
    let app_url =
        std::env::var("GETRICH_CREDENTIAL_ROTATION_APP_DB_URL").expect("dedicated app fixture");
    let mut owner = PgConnection::connect(&owner_url).await.unwrap();
    let old_key = URL_SAFE_NO_PAD.encode([7; 32]);
    let new_key = URL_SAFE_NO_PAD.encode([8; 32]);
    let signing = legacy_visitor_signing_key_encoded(&old_key).unwrap();
    let old = CredentialCrypto::from_encoded(&old_key).unwrap();
    let new = CredentialCrypto::from_separated_encoded(&new_key, &old_key, &signing).unwrap();
    let ws: Uuid = sqlx::query_scalar("SELECT id FROM facai.workspaces WHERE slug='studio'")
        .fetch_one(&mut owner)
        .await
        .unwrap();
    let account = Uuid::new_v4();
    let revision = Uuid::new_v4();
    let vault_revision = Uuid::new_v4();
    let device = Uuid::new_v4();
    let user = Uuid::new_v4();
    let state_digest = "a".repeat(64);
    let ws_s = ws.to_string();
    let acct_s = account.to_string();
    let vault_s = vault_revision.to_string();
    let device_s = device.to_string();
    let integration_ctx = context("integration-settings", "studio", "etsy");
    let oauth_ctx = context("integration-oauth-intent", "studio", &state_digest);
    let gmail_ctx = context("gmail-oauth-tokens", &ws_s, &acct_s);
    let vault_ctx = context("vaultwarden-master-password", "studio", &vault_s);
    let push_ctx = context("mail-web-push", "production-admin", &device_s);
    let bot = Uuid::new_v4();
    let grant = Uuid::new_v4();
    let wechat = getrich_db::wechat_bot::WechatBinding::new(ws, bot, grant);
    sqlx::query("INSERT INTO facai.chat_connections(workspace_id,connection_id,channel,provider,provider_integration_ref,provider_account_id,display_name)
        VALUES ($1,$2,'wechat','wechat_ilink','wechat-bot','fixture-bot','Fixture')")
        .bind(ws).bind(bot).execute(&mut owner).await.unwrap();
    sqlx::query("INSERT INTO facai.wechat_bot_accounts(workspace_id,connection_id,credential_id,owner_id,encrypted_token,encrypted_context)
        VALUES ($1,$2,$3,'fixture-peer',$4,$5)")
        .bind(ws).bind(bot).bind(grant)
        .bind(old.encrypt("synthetic bot", &wechat.token()).unwrap())
        .bind(old.encrypt("synthetic context", &wechat.context()).unwrap())
        .execute(&mut owner).await.unwrap();
    let integration_sealed = old
        .encrypt("synthetic integration", &integration_ctx)
        .unwrap();
    let oauth_sealed = old
        .encrypt("synthetic consent payload", &oauth_ctx)
        .unwrap();
    let gmail_sealed = old.encrypt("synthetic gmail tokens", &gmail_ctx).unwrap();
    let vault_sealed = old.encrypt("synthetic vault password", &vault_ctx).unwrap();
    let push_sealed = old
        .encrypt("synthetic browser subscription", &push_ctx)
        .unwrap();
    sqlx::query("INSERT INTO facai.integration_settings(provider,revision,encrypted_config) VALUES('etsy',$1,$2)")
        .bind(revision).bind(&integration_sealed).execute(&mut owner).await.unwrap();
    sqlx::query("INSERT INTO facai.integration_oauth_intents(state_digest,provider,configuration_revision,session_binding,origin,encrypted_payload,expires_at)
        VALUES($1,'etsy',$2,$3,'https://fixture.test',$4,clock_timestamp()+interval '600 seconds')")
        .bind(&state_digest).bind(revision).bind("b".repeat(64)).bind(&oauth_sealed).execute(&mut owner).await.unwrap();
    sqlx::query("INSERT INTO facai.mail_accounts(workspace_id,id,address,connector,provider,grant_id,visibility)
        VALUES($1,$2,'fixture@example.test','gmail','gmail','rotation-fixture','workspace')")
        .bind(ws).bind(account).execute(&mut owner).await.unwrap();
    sqlx::query("INSERT INTO facai.gmail_oauth_credentials(workspace_id,account_id,verified_email,encrypted_tokens,token_version,auth_generation)
        VALUES($1,$2,'fixture@example.test',$3,7,9)")
        .bind(ws).bind(account).bind(&gmail_sealed).execute(&mut owner).await.unwrap();
    sqlx::query("INSERT INTO facai.vaultwarden_connection(revision,origin,enabled,verified_version,credential_owner,vault_email,encrypted_master_password)
        VALUES($1,'https://vault.fixture.test',false,NULL,'fixture@example.test','fixture@example.test',$2)")
        .bind(vault_revision).bind(&vault_sealed).execute(&mut owner).await.unwrap();
    sqlx::query("INSERT INTO facai.users(id,auth_subject,display_name) VALUES($1,'production-admin:fixture@example.test','Fixture')")
        .bind(user).execute(&mut owner).await.unwrap();
    sqlx::query("INSERT INTO facai.mail_push_subscriptions(id,user_id,endpoint_hash,encrypted_subscription,time_zone)
        VALUES($1,$2,'fixture-endpoint',$3,'UTC')")
        .bind(device).bind(user).bind(&push_sealed).execute(&mut owner).await.unwrap();
    sqlx::query("INSERT INTO facai.gmail_oauth_pending_states(state,origin,session_email,client_id,code_verifier,expires_at)
        VALUES ('fixture-state','https://fixture.test','','fixture-client','synthetic verifier',clock_timestamp()+interval '5 minutes')")
        .execute(&mut owner).await.unwrap();
    assert!(matches!(
        rotate_credentials(&mut owner, &old, &new, RotationMode::DryRun).await,
        Err(RotationError::PendingGmailConsent)
    ));
    sqlx::query("UPDATE facai.gmail_oauth_pending_states SET expires_at=clock_timestamp()-interval '1 second' WHERE state='fixture-state'")
        .execute(&mut owner).await.unwrap();

    // Runtime role can verify but never mutate the marker; even idle runtime
    // DB sessions prohibit offline maintenance.
    let app = open_url_pool(&app_url, 1).await.unwrap();
    validate_runtime_keys(&app, Some(&old)).await.unwrap();
    let dav = WebDavStore::new(app.clone());
    dav.write_settings(None, true, "fixture@example.test")
        .await
        .unwrap();
    let (credential, password) = dav
        .create_credential(
            "fixture@example.test",
            "Sync",
            Some("sync-fixture"),
            "/",
            WebDavPermission::Readwrite,
            &old,
        )
        .await
        .unwrap();
    let initial = webdav_state(&mut owner, credential.id).await;
    assert!(initial.2.is_some());
    let legacy_id = Uuid::new_v4();
    let legacy_verifier = hash_webdav_app_password(&legacy_id.to_string(), "synthetic legacy");
    sqlx::query(
        "INSERT INTO facai.webdav_credentials
         (id, workspace_id, owner_email, app_name, username, password_verifier, root_path, permission)
         VALUES ($1, $2, 'fixture@example.test', 'Legacy', 'legacy-fixture', $3, '/', 'readonly')",
    )
    .bind(legacy_id)
    .bind(ws)
    .bind(&legacy_verifier)
    .execute(&mut owner)
    .await
    .unwrap();
    assert!(validate_runtime_keys(&app, Some(&new)).await.is_err());
    assert!(matches!(
        rotate_credentials(&mut owner, &old, &new, RotationMode::DryRun).await,
        Err(RotationError::OfflineOwnerRequired)
    ));
    app.close().await;

    let dry = rotate_credentials(&mut owner, &old, &new, RotationMode::DryRun)
        .await
        .unwrap();
    assert_eq!(
        (
            dry.integration_settings,
            dry.oauth_intents,
            dry.gmail_tokens,
            dry.vault_passwords,
            dry.webdav_passwords,
            dry.push_subscriptions,
            dry.expired_gmail_intents
        ),
        (1, 1, 1, 1, 1, 1, 1)
    );
    assert!(!dry.already_current);
    assert!(webdav_state(&mut owner, credential.id).await == initial);
    // Failure late in the transaction (last store) rolls back earlier writes,
    // including expired pending-consent cleanup and the fingerprint.
    let bad_push = old
        .encrypt(
            "different scope",
            &context("mail-web-push", "local-preview", &device_s),
        )
        .unwrap();
    sqlx::query("UPDATE facai.mail_push_subscriptions SET encrypted_subscription=$1 WHERE id=$2")
        .bind(&bad_push)
        .bind(device)
        .execute(&mut owner)
        .await
        .unwrap();
    assert!(matches!(
        rotate_credentials(&mut owner, &old, &new, RotationMode::Execute).await,
        Err(RotationError::Credential("mail_push_subscriptions"))
    ));
    assert!(webdav_state(&mut owner, credential.id).await == initial);
    let actual: String = sqlx::query_scalar(
        "SELECT encrypted_config FROM facai.integration_settings WHERE provider='etsy'",
    )
    .fetch_one(&mut owner)
    .await
    .unwrap();
    assert_eq!(actual, integration_sealed);
    let expired: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM facai.gmail_oauth_pending_states WHERE state='fixture-state'",
    )
    .fetch_one(&mut owner)
    .await
    .unwrap();
    assert_eq!(expired, 1);
    sqlx::query("UPDATE facai.mail_push_subscriptions SET encrypted_subscription=$1 WHERE id=$2")
        .bind(&push_sealed)
        .bind(device)
        .execute(&mut owner)
        .await
        .unwrap();
    let wrong = CredentialCrypto::from_encoded(&URL_SAFE_NO_PAD.encode([9; 32])).unwrap();
    assert!(matches!(
        rotate_credentials(&mut owner, &wrong, &new, RotationMode::Execute).await,
        Err(RotationError::IdentityMismatch)
    ));
    let mixed = new
        .encrypt("synthetic integration", &integration_ctx)
        .unwrap();
    sqlx::query("UPDATE facai.integration_settings SET encrypted_config=$1 WHERE provider='etsy'")
        .bind(&mixed)
        .execute(&mut owner)
        .await
        .unwrap();
    assert!(
        rotate_credentials(&mut owner, &old, &new, RotationMode::Execute)
            .await
            .is_err()
    );
    sqlx::query("UPDATE facai.integration_settings SET encrypted_config=$1 WHERE provider='etsy'")
        .bind(&integration_sealed)
        .execute(&mut owner)
        .await
        .unwrap();

    let executed = rotate_credentials(&mut owner, &old, &new, RotationMode::Execute)
        .await
        .unwrap();
    assert_eq!(executed, dry);
    assert_eq!(executed.wechat_secrets, 2);
    let (bot_token, reply_context): (String, String) = sqlx::query_as(
        "SELECT encrypted_token,encrypted_context
        FROM facai.wechat_bot_accounts WHERE connection_id=$1",
    )
    .bind(bot)
    .fetch_one(&mut owner)
    .await
    .unwrap();
    assert_eq!(
        new.decrypt(&bot_token, &wechat.token()).unwrap(),
        "synthetic bot"
    );
    assert_eq!(
        new.decrypt(&reply_context, &wechat.context()).unwrap(),
        "synthetic context"
    );
    assert!(new.decrypt(&bot_token, &wechat.context()).is_err());
    let rotated = webdav_state(&mut owner, credential.id).await;
    assert_eq!(rotated.0, initial.0);
    assert!(rotated.1 == initial.1 && rotated.2 != initial.2);
    let repeated = rotate_credentials(&mut owner, &old, &new, RotationMode::Execute)
        .await
        .unwrap();
    assert!(repeated.already_current);
    assert!(
        rotate_credentials(&mut owner, &old, &new, RotationMode::Verify)
            .await
            .unwrap()
            .already_current
    );
    let app = open_url_pool(&app_url, 1).await.unwrap();
    validate_runtime_keys(&app, Some(&new)).await.unwrap();
    let mut tx = app.begin().await.unwrap();
    let copied = WebDavStore::read_credential_password(&mut tx, &new, credential.id, 1)
        .await
        .unwrap();
    assert!(copied.as_str() == password);
    tx.commit().await.unwrap();
    let (_, replacement_password) = WebDavStore::new(app.clone())
        .reset_credential_password(credential.id, &new)
        .await
        .unwrap();
    let reset = webdav_state(&mut owner, credential.id).await;
    assert_eq!(reset.0, 2);
    assert!(validate_runtime_keys(&app, Some(&old)).await.is_err());
    assert!(validate_runtime_keys(&app, None).await.is_err());
    assert!(
        sqlx::query("UPDATE facai.credential_key_state SET separated=false")
            .execute(&app)
            .await
            .is_err()
    );
    app.close().await;

    let actual: (Uuid, String) = sqlx::query_as(
        "SELECT revision,encrypted_config FROM facai.integration_settings WHERE provider='etsy'",
    )
    .fetch_one(&mut owner)
    .await
    .unwrap();
    assert_eq!(actual.0, revision);
    assert_eq!(
        new.decrypt(&actual.1, &integration_ctx).unwrap(),
        "synthetic integration"
    );
    let actual: String = sqlx::query_scalar(
        "SELECT encrypted_payload FROM facai.integration_oauth_intents WHERE state_digest=$1",
    )
    .bind(&state_digest)
    .fetch_one(&mut owner)
    .await
    .unwrap();
    assert_eq!(
        new.decrypt(&actual, &oauth_ctx).unwrap(),
        "synthetic consent payload"
    );
    let actual:(i64,i32,String)=sqlx::query_as("SELECT token_version,auth_generation,encrypted_tokens FROM facai.gmail_oauth_credentials WHERE workspace_id=$1 AND account_id=$2").bind(ws).bind(account).fetch_one(&mut owner).await.unwrap();
    assert_eq!((actual.0, actual.1), (7, 9));
    assert_eq!(
        new.decrypt(&actual.2, &gmail_ctx).unwrap(),
        "synthetic gmail tokens"
    );
    let actual:(Uuid,String)=sqlx::query_as("SELECT revision,encrypted_master_password FROM facai.vaultwarden_connection WHERE singleton").fetch_one(&mut owner).await.unwrap();
    assert_eq!(actual.0, vault_revision);
    assert_eq!(
        new.decrypt(&actual.1, &vault_ctx).unwrap(),
        "synthetic vault password"
    );
    let actual: String = sqlx::query_scalar(
        "SELECT encrypted_subscription FROM facai.mail_push_subscriptions WHERE id=$1",
    )
    .bind(device)
    .fetch_one(&mut owner)
    .await
    .unwrap();
    assert_eq!(
        new.decrypt(&actual, &push_ctx).unwrap(),
        "synthetic browser subscription"
    );
    assert!(old.decrypt(&actual, &push_ctx).is_err());
    // Simulate newer credential writes before reverse migration. Roll back
    // encryption, never restore stale database or lose current token version.
    let replacement = new
        .encrypt("synthetic refreshed tokens", &gmail_ctx)
        .unwrap();
    sqlx::query("UPDATE facai.gmail_oauth_credentials SET encrypted_tokens=$1,token_version=8 WHERE workspace_id=$2 AND account_id=$3")
        .bind(replacement).bind(ws).bind(account).execute(&mut owner).await.unwrap();
    rotate_credentials(&mut owner, &new, &old, RotationMode::Execute)
        .await
        .unwrap();
    let actual:(i64,String)=sqlx::query_as("SELECT token_version,encrypted_tokens FROM facai.gmail_oauth_credentials WHERE workspace_id=$1 AND account_id=$2")
        .bind(ws).bind(account).fetch_one(&mut owner).await.unwrap();
    assert_eq!(actual.0, 8);
    assert_eq!(
        old.decrypt(&actual.1, &gmail_ctx).unwrap(),
        "synthetic refreshed tokens"
    );
    let app = open_url_pool(&app_url, 1).await.unwrap();
    validate_runtime_keys(&app, Some(&old)).await.unwrap();
    let reversed = webdav_state(&mut owner, credential.id).await;
    assert!(reversed.0 == reset.0 && reversed.1 == reset.1 && reversed.2 != reset.2);
    assert!(webdav_state(&mut owner, legacy_id).await == (1, legacy_verifier, None));
    let mut tx = app.begin().await.unwrap();
    let copied = WebDavStore::read_credential_password(&mut tx, &old, credential.id, 2)
        .await
        .unwrap();
    assert!(copied.as_str() == replacement_password);
    tx.commit().await.unwrap();
    assert!(validate_runtime_keys(&app, Some(&new)).await.is_err());
    app.close().await;
}
