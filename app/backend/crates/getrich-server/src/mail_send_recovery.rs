//! Read-back of ambiguous structured Gmail sends through Nylas. This module
//! never calls a send endpoint, not even after all read attempts fail.
use chrono::{DateTime, Utc};
use getrich_db::{
    mail_archive::MailArchiveStore, mail_conversations::MailConversationStore, pool::DbError,
};
use getrich_integrations::nylas::{NylasClient, NylasSettings};
use serde_json::Value;
use uuid::Uuid;

pub(crate) fn google(provider: Option<&str>) -> bool {
    provider.is_some_and(|p| p.eq_ignore_ascii_case("google") || p.eq_ignore_ascii_case("gmail"))
}

fn marker(id: Uuid) -> String {
    format!("getrich-send-v1.{id}")
}

pub(crate) fn attach_marker(body: &mut Value, id: Uuid) {
    body["metadata"] = serde_json::json!({"key1": marker(id)});
}

pub(crate) async fn arm(
    archive: &MailArchiveStore,
    id: Uuid,
    token: Uuid,
) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar("SELECT facai.arm_mail_lost_ack($1,$2)")
        .bind(id)
        .bind(token)
        .fetch_one(archive.pool())
        .await?)
}

fn identity(raw: &Value) -> Option<&str> {
    raw.as_str()
        .filter(|id| !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control))
}

fn exact_sent<'a>(
    envelope: &'a Value,
    grant: &str,
    tag: &str,
    first_submission: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Option<(&'a str, &'a str)> {
    if !matches!(envelope.get("next_cursor"), None | Some(Value::Null))
        && envelope["next_cursor"].as_str() != Some("")
    {
        return None;
    }
    let [row] = envelope["data"].as_array()?.as_slice() else {
        return None;
    };
    let date = row["date"].as_i64()?;
    if row["grant_id"].as_str() != Some(grant)
        || row["metadata"]["key1"].as_str() != Some(tag)
        || !row["folders"]
            .as_array()?
            .iter()
            .any(|folder| folder.as_str() == Some("SENT"))
        // Gmail uses integer seconds; permit bounded clock skew, never prove an
        // older unrelated mail solely because its subject/recipients match.
        || date < first_submission.timestamp().saturating_sub(300)
        || date > now.timestamp().saturating_add(300)
    {
        return None;
    }
    Some((identity(&row["id"])?, identity(&row["thread_id"])?))
}

pub(crate) async fn check_one(
    archive: &MailArchiveStore,
    client: &NylasClient,
    settings: &NylasSettings,
    grant: &str,
) -> Result<bool, DbError> {
    let app = &settings.application_id;
    let region = settings.region_str();
    let job = sqlx::query_as::<_, (Uuid, i16, DateTime<Utc>)>(
        "SELECT id,evidence_attempt,created_at FROM facai.claim_mail_lost_ack($1,$2,$3)",
    )
    .bind(app)
    .bind(region)
    .bind(grant)
    .fetch_optional(archive.pool())
    .await?;
    let Some((id, attempt, created_at)) = job else {
        return Ok(false);
    };
    let tag = marker(id);
    let Ok(response) = client.messages_by_send_marker(settings, grant, &tag).await else {
        return Ok(true); // attempt consumed; never guess or submit
    };
    let Some((message, thread)) = exact_sent(&response, grant, &tag, created_at, Utc::now()) else {
        return Ok(true);
    };
    let proof = sqlx::query_scalar::<_, Option<Value>>(
        "SELECT facai.finish_mail_lost_ack($1,$2,$3,$4,$5,$6,$7)",
    )
    .bind(app)
    .bind(region)
    .bind(grant)
    .bind(id)
    .bind(attempt)
    .bind(message)
    .bind(thread)
    .fetch_one(archive.pool())
    .await?;
    if let Some(proof) = proof {
        if let Some(digest) = proof["preparedDigest"].as_str()
            && archive
                .confirm_receipt(app, region, grant, digest, message, Some(thread))
                .await
                .is_err()
        {
            tracing::warn!("Recovered send evidence; open tracking link could not be restored");
        }
        if let Some(intent) = proof["replyIntent"].as_str()
            && MailConversationStore::new(archive.pool().clone())
                .complete_send_link(app, region, grant, intent, message, Some(thread))
                .await
                .is_err()
        {
            tracing::warn!("Recovered send evidence; thread link deferred to synchronization");
        }
        // Never archive late: the original thread could now contain a reply.
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requires_a_complete_exact_singleton_in_gmails_sent_folder() {
        let now = Utc::now();
        let tag = "getrich-send-v1-test";
        let row = json!({
            "id":"sent-id","thread_id":"thread","grant_id":"fixture",
            "metadata":{"key1":tag},"folders":["SENT"],"date":now.timestamp()
        });
        let page = |rows: Vec<Value>| json!({"data":rows,"next_cursor":null});
        assert_eq!(
            exact_sent(&page(vec![row.clone()]), "fixture", tag, now, now),
            Some(("sent-id", "thread"))
        );
        for patch in [
            json!({"grant_id":"other"}),
            json!({"folders":["INBOX"]}),
            json!({"metadata":{"key1":"other"}}),
            json!({"date":0}),
            json!({"id":""}),
        ] {
            let mut altered = row.clone();
            altered
                .as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            assert!(exact_sent(&page(vec![altered]), "fixture", tag, now, now).is_none());
        }
        assert!(exact_sent(&page(vec![]), "fixture", tag, now, now).is_none());
        assert!(
            exact_sent(
                &page(vec![row.clone(), row.clone()]),
                "fixture",
                tag,
                now,
                now
            )
            .is_none()
        );
        assert!(
            exact_sent(
                &json!({"data":[row],"next_cursor":"unfinished"}),
                "fixture",
                tag,
                now,
                now
            )
            .is_none()
        );
    }

    #[tokio::test]
    #[ignore = "requires disposable PostgreSQL: app/backend/tests/run-rust-postgres.sh"]
    async fn lost_send_ack_reads_same_gmail_once_visible_without_a_second_send() {
        use crate::{
            integration_settings::SavedNylasSettings,
            mail_worker::{MAIL_SEND_KIND, MAIL_SEND_QUEUE, MailSendPayload, supervise_mail_send},
        };
        use axum::{
            Json, Router,
            extract::{Query, State},
            http::StatusCode,
            routing::{get, post},
        };
        use getrich_core::contracts::{IntegrationCallbackState, NylasRegion};
        use getrich_db::jobs::{BackgroundJobQueue, SYSTEM_WORKSPACE_ID};
        use std::{
            collections::HashMap,
            sync::{
                Arc, Mutex,
                atomic::{AtomicUsize, Ordering},
            },
            time::Duration,
        };
        const APP: &str = "lost-ack-fixture-app";
        const GRANT: &str = "lost-ack-fixture-grant";
        let owner_url = std::env::var("GETRICH_RECONCILE_FIXTURE_OWNER").unwrap();
        let sync_url = std::env::var("GETRICH_RECONCILE_FIXTURE_SYNC").unwrap();
        for (dsn, user) in [
            (&owner_url, "facai_owner"),
            (&sync_url, "getrich_mail_sync"),
        ] {
            let u = url::Url::parse(dsn).unwrap();
            assert_eq!(u.host_str(), Some("127.0.0.1"));
            assert_eq!(u.path(), "/reconciliation_fixture");
            assert_eq!(u.username(), user);
            assert!(u.port().is_some_and(|port| port > 1023 && port != 5432));
        }
        let owner = sqlx::PgPool::connect(&owner_url).await.unwrap();
        let sync = sqlx::PgPool::connect(&sync_url).await.unwrap();
        sqlx::query(
            "SELECT facai.upsert_local_nylas_binding($1,'us',$2,'lostack@example.test','google')",
        )
        .bind(APP)
        .bind(GRANT)
        .execute(&owner)
        .await
        .unwrap();

        #[derive(Default)]
        struct Calls {
            marker: Mutex<Option<String>>,
            send: AtomicUsize,
            reads: AtomicUsize,
        }
        let calls = Arc::new(Calls::default());
        let mock=Router::new().route(&format!("/v3/grants/{GRANT}/messages/send"),
            post(|State(c):State<Arc<Calls>>,Json(body):Json<Value>|async move {
                c.send.fetch_add(1,Ordering::SeqCst);
                let tag=body["metadata"]["key1"].as_str().expect("marker persisted before send");
                *c.marker.lock().unwrap()=Some(tag.to_owned());
                // Upstream has the submitted message but the caller loses its receipt.
                (StatusCode::BAD_GATEWAY,Json(json!({"error":{"type":"provider_error"}})))
            })).route(&format!("/v3/grants/{GRANT}/messages"),
            get(|State(c):State<Arc<Calls>>,Query(q):Query<HashMap<String,String>>|async move {
                let tag=c.marker.lock().unwrap().clone().unwrap();
                assert_eq!(q["metadata_pair"],format!("key1:{tag}"));
                assert_eq!(q["limit"],"2");
                assert_eq!(q.len(),3);
                if c.reads.fetch_add(1,Ordering::SeqCst)==0 {
                    Json(json!({"data":[]}))
                } else {
                    Json(json!({"data":[{
                        "id":"gmail-sent-id","thread_id":"gmail-thread","grant_id":GRANT,
                        "metadata":{"key1":tag},"folders":["SENT"],"date":Utc::now().timestamp()
                    }]}))
                }
            })).with_state(calls.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let mock_server = tokio::spawn(async move { axum::serve(listener, mock).await.unwrap() });
        let config = SavedNylasSettings {
            enabled: true,
            application_id: APP.to_owned(),
            region: NylasRegion::Us,
            api_key: "fixture-only".to_owned(),
            webhook_secret: None,
            webhook_destination_id: None,
            webhook_enabled: false,
            sync_enabled: false,
            tracking_enabled: true,
            callback_state: IntegrationCallbackState::Unknown,
            callback_checked_url: None,
        };
        let settings = config.settings(Some(base.clone()));
        let (_keep, live) = tokio::sync::watch::channel(Some(config));
        let (stop, rx) = tokio::sync::watch::channel(false);
        let queue =
            BackgroundJobQueue::new(sync.clone(), SYSTEM_WORKSPACE_ID, MAIL_SEND_QUEUE).unwrap();
        let envelope = MailSendPayload {
            owner_scope: None,
            app_id: APP.to_owned(),
            region: "us".into(),
            account_id: GRANT.into(),
            request_key: "fixture-lost-ack".into(),
            payload: json!({"to":[{"email":"recipient@example.test"}],"body":"synthetic only"}),
            prepared_digest: None,
            archive_target: None,
            restore_inbox_target: None,
            source_thread: None,
            source_message: None,
        };
        let queued = queue
            .enqueue_with_payload(
                MAIL_SEND_KIND,
                "fixture-lost-ack",
                "fixture-lost-ack",
                Utc::now(),
                3,
                Some(&serde_json::to_value(envelope).unwrap()),
            )
            .await
            .unwrap()
            .job;
        let worker = tokio::spawn(supervise_mail_send(
            sync.clone(),
            live,
            Some(base),
            rx,
            None,
        ));
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                if queue
                    .find_mail_send(Some(queued.id), None)
                    .await
                    .unwrap()
                    .unwrap()
                    .status
                    == "blocked"
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        stop.send(true).unwrap();
        worker.await.unwrap();
        assert_eq!(
            calls.marker.lock().unwrap().as_deref(),
            Some(marker(queued.id).as_str())
        );
        let archive = MailArchiveStore::new(sync);
        let client = NylasClient::new();
        assert!(
            !check_one(&archive, &client, &settings, GRANT)
                .await
                .unwrap()
        ); // not due
        for state in ["blocked", "succeeded"] {
            sqlx::query("UPDATE facai.background_jobs SET mail_evidence_next_at=clock_timestamp()-interval '1 second' WHERE id=$1")
                .bind(queued.id).execute(&owner).await.unwrap();
            assert!(
                check_one(&archive, &client, &settings, GRANT)
                    .await
                    .unwrap()
            );
            let record = queue
                .find_mail_send(Some(queued.id), None)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(record.status, state);
            let payload = record.payload.unwrap();
            assert!(!payload.as_object().unwrap().contains_key("payload"));
            assert_eq!(
                payload["provider_message_id"].as_str(),
                (state == "succeeded").then_some("gmail-sent-id")
            );
            if state == "succeeded" {
                assert!(payload["sent_copy_confirmed_at"].is_string());
            }
        }
        assert!(
            !check_one(&archive, &client, &settings, GRANT)
                .await
                .unwrap()
        );
        assert_eq!(calls.send.load(Ordering::SeqCst), 1);
        assert_eq!(calls.reads.load(Ordering::SeqCst), 2);
        assert_eq!(queue.latest_error_code(queued.id).await.unwrap(), None);
        mock_server.abort();
    }
}
