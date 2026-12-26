//! Disposable migrated PostgreSQL fixture; do not run against a deployment.
use getrich_core::crypto::CredentialCrypto;
use getrich_db::integration_settings::{
    IntegrationSettingsStore, OAuthIntentCreated, OAuthIntentStart, Provider,
};
use getrich_db::pool::open_url_pool;

#[tokio::test]
#[ignore = "requires isolated migrated PostgreSQL fixture (GETRICH_INTEGRATION_OAUTH_TEST_DB_URL)"]
async fn durable_consent_is_exact_bound_and_consumed_once() {
    let url = std::env::var("GETRICH_INTEGRATION_OAUTH_TEST_DB_URL").expect("isolated fixture");
    let pool = open_url_pool(&url, 6).await.unwrap();
    let crypto =
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
    let store = IntegrationSettingsStore::new(pool.clone(), crypto.clone());
    let revision = store
        .write(Provider::Etsy, None, &serde_json::json!({"fixture":true}))
        .await
        .unwrap()
        .unwrap();
    let other_revision = store
        .write(
            Provider::MetaFacebook,
            None,
            &serde_json::json!({"fixture":true}),
        )
        .await
        .unwrap()
        .unwrap();
    let state = "a".repeat(64);
    let other_tab = "b".repeat(64);
    let session = "c".repeat(64);
    let wrong_session = "d".repeat(64);
    let scopes = vec!["shops_r".to_owned()];
    macro_rules! start {
        ($digest:expr) => {
            OAuthIntentStart {
                provider: Provider::Etsy,
                state_digest: $digest,
                session_binding: &session,
                configuration_revision: revision,
                origin: "https://example.test",
                redirect_uri: "https://example.test/api/integrations/etsy/callback",
                code_verifier: Some("fixture-pkce-secret"),
                scopes: &scopes,
            }
        };
    }
    // Two separate browser tabs cannot overwrite each other.
    assert_eq!(
        store
            .create_integration_oauth_intent(start!(&state))
            .await
            .unwrap(),
        OAuthIntentCreated::Created
    );
    assert_eq!(
        store
            .create_integration_oauth_intent(start!(&other_tab))
            .await
            .unwrap(),
        OAuthIntentCreated::Created
    );

    // Secret verifier is never persisted in plaintext.
    let encrypted: String = sqlx::query_scalar(
        "SELECT encrypted_payload FROM facai.integration_oauth_intents WHERE state_digest=$1",
    )
    .bind(&state)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!encrypted.contains("fixture-pkce-secret"));

    // A new store instance (simulated app restart) can finish both durable intents.
    drop(store);
    let restarted = IntegrationSettingsStore::new(pool.clone(), crypto);
    assert!(
        restarted
            .consume_integration_oauth_intent(
                Provider::Etsy,
                &state,
                &wrong_session,
                "https://example.test"
            )
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        restarted
            .consume_integration_oauth_intent(
                Provider::Etsy,
                &state,
                &session,
                "https://other.test"
            )
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        restarted
            .consume_integration_oauth_intent(
                Provider::MetaFacebook,
                &state,
                &session,
                "https://example.test"
            )
            .await
            .unwrap()
            .is_none()
    );

    // Concurrent correct callbacks: only one can succeed.
    let (first, second) = tokio::join!(
        restarted.consume_integration_oauth_intent(
            Provider::Etsy,
            &state,
            &session,
            "https://example.test"
        ),
        restarted.consume_integration_oauth_intent(
            Provider::Etsy,
            &state,
            &session,
            "https://example.test"
        ),
    );
    let first = first.unwrap();
    let second = second.unwrap();
    assert_ne!(first.is_some(), second.is_some());
    let consumed = first.or(second).unwrap();
    assert_eq!(consumed.configuration_revision, revision);
    assert_eq!(
        consumed.code_verifier.as_deref(),
        Some("fixture-pkce-secret")
    );
    assert_eq!(consumed.scopes, scopes);
    assert!(
        restarted
            .consume_integration_oauth_intent(
                Provider::Etsy,
                &state,
                &session,
                "https://example.test"
            )
            .await
            .unwrap()
            .is_none()
    );

    // Config drift cannot mint a new consent for stale configuration; a
    // previously issued intent retains its old revision for callback CAS.
    let current_revision = restarted
        .write(
            Provider::Etsy,
            Some(revision),
            &serde_json::json!({"fixture":false}),
        )
        .await
        .unwrap()
        .unwrap();
    assert_ne!(current_revision, revision);
    assert_eq!(
        restarted
            .create_integration_oauth_intent(start!(&"e".repeat(64)))
            .await
            .unwrap(),
        OAuthIntentCreated::ConfigurationChanged
    );
    let old = restarted
        .consume_integration_oauth_intent(
            Provider::Etsy,
            &other_tab,
            &session,
            "https://example.test",
        )
        .await
        .unwrap()
        .unwrap();
    assert_ne!(old.configuration_revision, current_revision);

    // DB enforces real TTL, independently of server process clock.
    let expired = "f".repeat(64);
    sqlx::query("INSERT INTO facai.integration_oauth_intents
        (state_digest,provider,configuration_revision,session_binding,origin,encrypted_payload,created_at,expires_at)
        VALUES($1,'meta-facebook',$2,$3,'https://example.test','sealed-expired-fixture',
               clock_timestamp()-interval '20 minutes',clock_timestamp()-interval '10 minutes')")
        .bind(&expired).bind(other_revision).bind(&session).execute(&pool).await.unwrap();
    assert!(
        restarted
            .consume_integration_oauth_intent(
                Provider::MetaFacebook,
                &expired,
                &session,
                "https://example.test"
            )
            .await
            .unwrap()
            .is_none()
    );
}
