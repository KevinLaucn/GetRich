// The exact legacy retrieval token must be retired without changing any
// message/label/history data, and its discarded R2 reference cannot survive.
use chrono::Utc;
use getrich_core::crypto::CredentialCrypto;
use getrich_db::gmail::{GmailOAuthTokens, PostgresGmailStore};
use serde_json::json;
use sqlx::PgPool;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via run-rust-postgres.sh"]
async fn gmail_attachment_refresh_retires_only_exact_legacy_ref() {
    let app = PgPool::connect(&std::env::var("GETRICH_INTEGRATIONS_E2E_TEST_DB_URL").unwrap())
        .await
        .unwrap();
    let owner = PgPool::connect(&std::env::var("GETRICH_INTEGRATIONS_E2E_OWNER_DB_URL").unwrap())
        .await
        .unwrap();
    let store = PostgresGmailStore::new(
        app.clone(),
        CredentialCrypto::from_encoded("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap(),
    );
    let email = "attachment-part-identity@example.test";
    let grant = format!("gmail:{email}");
    let client = "attachment-identity-fixture";
    let (ws, acct) = store
        .upsert_account_with_tokens(
            client,
            &grant,
            email,
            Some("attachment-part-sub"),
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
    let message = "attachment-identity-msg";
    let observed = Utc::now();
    store.upsert_archived_message(ws,acct,&json!({
        "id":message, "thread_id":"attachment-identity-thread","date":1700000000,
        "gmail_history_id":"100","direction":"inbound","label_ids":["INBOX"],"subject":"original",
        "body_text":"preserve body",
        "attachments":[{"id":"old-token","filename":"same.pdf","content_type":"application/pdf","size":69,"is_inline":false}]
    }),observed).await.unwrap();
    let mid: uuid::Uuid = sqlx::query_scalar("SELECT id FROM facai.mail_messages WHERE workspace_id=$1 AND account_id=$2 AND external_id=$3").bind(ws).bind(acct).bind(message).fetch_one(&owner).await.unwrap();
    sqlx::query("INSERT INTO facai.mail_asset_refs(workspace_id,account_id,message_id,part_ref,part_kind,mime_type,byte_size,source_revision,auth_generation) VALUES($1,$2,$3,'old-token','att','application/octet-stream',0,'old',1)")
        .bind(ws).bind(acct).bind(mid).execute(&owner).await.unwrap();
    let parts = json!([
        {"id":"gmail-part:1","filename":"same.pdf","content_type":"application/pdf","size":69,"is_inline":false},
        {"id":"gmail-part:2","filename":"same.pdf","content_type":"application/pdf","size":69,"is_inline":false}
    ]);
    let fresh = Utc::now();
    let refresh = |generation: i32, history: &str| {
        sqlx::query_scalar::<_,bool>("SELECT facai.gmail_refresh_message_attachment_parts_guarded($1,$2,$3,$4,$5,$6,$7,$8::text::numeric,$9)")
        .bind(ws).bind(acct).bind(generation).bind(client).bind(&grant).bind(message).bind(fresh).bind(history.to_owned()).bind(&parts)
    };
    assert!(!refresh(99, "101").fetch_one(&app).await.unwrap());
    assert!(!refresh(1, "99").fetch_one(&app).await.unwrap());
    assert!(refresh(1, "101").fetch_one(&app).await.unwrap());
    assert!(!refresh(1, "101").fetch_one(&app).await.unwrap());
    let ids: Vec<String> = sqlx::query_scalar("SELECT external_id FROM facai.mail_attachments WHERE workspace_id=$1 AND message_id=$2 ORDER BY external_id").bind(ws).bind(mid).fetch_all(&owner).await.unwrap();
    assert_eq!(ids, vec!["gmail-part:1", "gmail-part:2"]);
    let old_count:i64=sqlx::query_scalar("SELECT count(*) FROM facai.mail_asset_refs WHERE workspace_id=$1 AND account_id=$2 AND message_id=$3 AND part_ref='old-token'").bind(ws).bind(acct).bind(mid).fetch_one(&owner).await.unwrap();
    assert_eq!(old_count, 0);
    let (history,labels,subject):(String,Vec<String>,String)=sqlx::query_as("SELECT gmail_history_id::text,gmail_label_ids,subject FROM facai.mail_messages WHERE workspace_id=$1 AND id=$2").bind(ws).bind(mid).fetch_one(&owner).await.unwrap();
    assert_eq!(history, "100");
    assert_eq!(labels, vec!["INBOX"]);
    assert_eq!(subject, "original");
}
