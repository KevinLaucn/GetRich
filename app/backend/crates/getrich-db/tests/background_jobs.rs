use chrono::{Duration, Utc};
use getrich_db::jobs::BackgroundJobQueue;
use getrich_db::pool::{DbError, open_url_pool};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn background_jobs_are_scoped_and_recover_leases() {
    let port = std::env::var("GETRICH_JOB_FIXTURE_PORT")
        .expect("use scripts/check-db-migrations.sh")
        .parse::<u16>()
        .unwrap();
    let password = std::env::var("GETRICH_JOB_FIXTURE_PASSWORD").unwrap();
    assert_eq!(password.len(), 64);
    assert!(password.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let db = open_url_pool(
        &format!("postgresql://facai_owner:{password}@127.0.0.1:{port}/facai"),
        6,
    )
    .await
    .expect("open isolated jobs fixture");

    let workspace: Uuid =
        sqlx::query_scalar("SELECT id FROM facai.workspaces WHERE slug = 'studio'")
            .fetch_one(&db)
            .await
            .unwrap();
    let other: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.workspaces (slug, name) VALUES ('jobs-fixture','Jobs fixture') RETURNING id",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    let queue = BackgroundJobQueue::new(db.clone(), workspace, "reminders").unwrap();
    let other_queue = BackgroundJobQueue::new(db.clone(), other, "reminders").unwrap();
    let job_kind = "crm.followup";
    let kinds = [job_kind];
    let lease = 120_000;
    let due = Utc::now() - Duration::seconds(5);
    let enqueue = |dedupe| queue.enqueue(job_kind, "customer-1", dedupe, due, 2);
    let (left, right) = tokio::try_join!(enqueue("followup-1"), enqueue("followup-1")).unwrap();
    assert_ne!(left.created, right.created);
    assert_eq!(left.job.id, right.job.id);
    assert!(matches!(
        queue
            .enqueue(job_kind, "customer-2", "followup-1", due, 2)
            .await,
        Err(DbError::DedupeConflict)
    ));
    assert!(other_queue.get(left.job.id).await.unwrap().is_none());
    assert!(other_queue.claim(&kinds, lease).await.unwrap().is_none());
    assert_eq!(
        queue.next_pending_run_at().await.unwrap(),
        Some(left.job.run_at)
    );
    assert_eq!(other_queue.next_pending_run_at().await.unwrap(), None);
    assert!(
        queue
            .claim(&["unregistered"], lease)
            .await
            .unwrap()
            .is_none()
    );

    let (a, b) = tokio::try_join!(queue.claim(&kinds, lease), queue.claim(&kinds, lease)).unwrap();
    assert_ne!(a.is_some(), b.is_some());
    let first = a.or(b).unwrap();
    let token = first.lease_token.unwrap();
    assert_eq!(first.attempts, 1);
    assert!(queue.cancel(first.id).await.unwrap().is_none());
    let retry = queue
        .finish(first.id, token, "failed", Some("test_retry"), Some(due))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(retry.status, "pending");
    let second = queue.claim(&kinds, lease).await.unwrap().unwrap();
    let current = second.lease_token.unwrap();
    assert_eq!(second.attempts, 2);
    assert!(
        queue
            .finish(first.id, token, "succeeded", None, None)
            .await
            .unwrap()
            .is_none()
    );
    assert!(!queue.renew(first.id, token, lease).await.unwrap());
    assert!(queue.renew(second.id, current, lease).await.unwrap());
    assert_eq!(
        queue
            .finish(second.id, current, "failed", None, Some(due))
            .await
            .unwrap()
            .unwrap()
            .status,
        "failed"
    );

    let future = queue
        .enqueue(
            job_kind,
            "customer-1",
            "future",
            Utc::now() + Duration::hours(1),
            2,
        )
        .await
        .unwrap();
    assert_eq!(
        queue.next_pending_run_at().await.unwrap(),
        Some(future.job.run_at)
    );
    let soon = queue
        .enqueue(
            job_kind,
            "customer-1",
            "redis-rebuild",
            Utc::now() + Duration::minutes(2),
            2,
        )
        .await
        .unwrap();
    assert_eq!(
        queue.next_pending_run_at().await.unwrap(),
        Some(soon.job.run_at)
    );
    let legacy = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO facai.background_jobs
           (workspace_id, id, queue, job_type, dedupe_key, subject_ref, payload, next_run_at)
         VALUES ($1, $2, 'legacy_jobs', 'crm.followup', 'no-subject',
                 NULL, NULL, now() + interval '1 minute')",
    )
    .bind(other)
    .bind(legacy)
    .execute(&db)
    .await
    .unwrap();
    let jobs = BackgroundJobQueue::list_upcoming_pending(&db, 900, 256)
        .await
        .unwrap();
    assert!(
        jobs.iter()
            .any(|job| job.id == legacy && job.queue == "legacy_jobs")
    );
    let restored: Vec<_> = jobs
        .iter()
        .filter(|job| job.workspace_id == workspace && job.queue == "reminders")
        .collect();
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].id, soon.job.id);
    assert_eq!(restored[0].kind, job_kind);
    assert_eq!(restored[0].run_at, soon.job.run_at);
    assert_eq!(
        queue.cancel(soon.job.id).await.unwrap().unwrap().status,
        "cancelled"
    );
    assert!(
        !BackgroundJobQueue::list_upcoming_pending(&db, 900, 256)
            .await
            .unwrap()
            .iter()
            .any(|job| job.id == soon.job.id)
    );
    assert!(queue.claim(&kinds, lease).await.unwrap().is_none());
    assert_eq!(
        queue.cancel(future.job.id).await.unwrap().unwrap().status,
        "cancelled"
    );

    let orphan = enqueue("orphan").await.unwrap();
    let lost = queue.claim(&kinds, lease).await.unwrap().unwrap();
    let expire = |id| {
        sqlx::query("UPDATE facai.background_jobs SET lease_until = now() - interval '1 second' WHERE workspace_id=$1 AND id=$2").bind(workspace).bind(id).execute(&db)
    };
    expire(lost.id).await.unwrap();
    let recovered = queue.claim(&kinds, lease).await.unwrap().unwrap();
    assert_eq!(recovered.id, orphan.job.id);
    assert_ne!(lost.lease_token, recovered.lease_token);
    assert!(
        queue
            .finish(lost.id, lost.lease_token.unwrap(), "succeeded", None, None)
            .await
            .unwrap()
            .is_none()
    );
    expire(recovered.id).await.unwrap();
    assert!(queue.claim(&kinds, lease).await.unwrap().is_none());
    assert_eq!(
        queue.get(orphan.job.id).await.unwrap().unwrap().status,
        "failed"
    );
    let runs: Vec<(String, String)> = sqlx::query_as(
        "SELECT status, error_code FROM facai.background_job_runs WHERE workspace_id=$1 AND job_id=$2 ORDER BY attempt",
    )
    .bind(workspace)
    .bind(orphan.job.id)
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(runs, vec![("failed".into(), "lease_expired".into()); 2]);

    for status in ["succeeded", "blocked"] {
        let job = enqueue(status).await.unwrap().job;
        let claimed = queue.claim(&kinds, lease).await.unwrap().unwrap();
        assert_eq!(claimed.id, job.id);
        let finished = queue
            .finish(job.id, claimed.lease_token.unwrap(), status, None, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(finished.status, status);
    }
    assert!(queue.claim(&kinds, lease).await.unwrap().is_none());

    // Verify durable mail_send persistence: idempotency by request_key, cancel during undo window, and unconfirmed blocking.
    let send_queue = BackgroundJobQueue::new(
        db.clone(),
        getrich_db::jobs::SYSTEM_WORKSPACE_ID,
        "mail_send",
    )
    .unwrap();
    let expire_send = |id| {
        sqlx::query("UPDATE facai.background_jobs SET lease_until = now() - interval '1 second' WHERE workspace_id=$1 AND id=$2")
            .bind(getrich_db::jobs::SYSTEM_WORKSPACE_ID)
            .bind(id)
            .execute(&db)
    };
    let send_payload = serde_json::json!({
        "account_id": "acc-1",
        "app_id": "app-1",
        "region": "us",
        "request_key": "1700000000000.00000000-0000-0000-0000-000000000001",
        "payload": { "subject": "Hello", "body": "World" }
    });
    let future_run = Utc::now() + Duration::seconds(30);
    let first_send = send_queue
        .enqueue_with_payload(
            "mail.send",
            "nylas/acc-1/req-1",
            "1700000000000.00000000-0000-0000-0000-000000000001",
            future_run,
            3,
            Some(&send_payload),
        )
        .await
        .unwrap();
    assert!(first_send.created);
    let dup_send = send_queue
        .enqueue_with_payload(
            "mail.send",
            "nylas/acc-1/req-1",
            "1700000000000.00000000-0000-0000-0000-000000000001",
            future_run,
            3,
            Some(&send_payload),
        )
        .await
        .unwrap();
    assert!(!dup_send.created);
    assert_eq!(dup_send.job.id, first_send.job.id);

    // Cancel during undo window prevents claim.
    let cancelled = send_queue
        .cancel_unsent_mail(first_send.job.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancelled.status, "cancelled");
    assert_eq!(
        cancelled.payload.unwrap()["payload"],
        serde_json::Value::Null
    );
    assert!(send_queue.claim_mail_send(lease).await.unwrap().is_none());

    // A crash before submission preserves the payload and allows a fenced retry.
    let due_send = send_queue
        .enqueue_with_payload(
            "mail.send",
            "nylas/acc-1/req-2",
            "1700000000000.00000000-0000-0000-0000-000000000002",
            due,
            3,
            Some(&send_payload),
        )
        .await
        .unwrap();
    let claimed_send = send_queue.claim_mail_send(lease).await.unwrap().unwrap();
    assert_eq!(claimed_send.id, due_send.job.id);
    assert_eq!(claimed_send.payload, Some(send_payload.clone()));
    assert_eq!(
        expire_send(claimed_send.id).await.unwrap().rows_affected(),
        1
    );
    let requeued = send_queue.claim_mail_send(lease).await.unwrap().unwrap();
    assert_eq!(requeued.id, claimed_send.id);
    assert_eq!(requeued.attempts, 2);
    assert_eq!(requeued.payload, Some(send_payload.clone()));
    assert!(
        !send_queue
            .begin_mail_submission(claimed_send.id, claimed_send.lease_token.unwrap(), true)
            .await
            .unwrap()
    );
    assert!(
        send_queue
            .begin_mail_submission(requeued.id, requeued.lease_token.unwrap(), true)
            .await
            .unwrap()
    );
    assert!(
        !send_queue
            .begin_mail_submission(requeued.id, requeued.lease_token.unwrap(), true)
            .await
            .unwrap()
    );
    // Once possibly submitted, an expired lease never permits another POST.
    assert_eq!(expire_send(requeued.id).await.unwrap().rows_affected(), 1);
    assert!(send_queue.claim_mail_send(lease).await.unwrap().is_none());
    let blocked_send = send_queue
        .find_mail_send(Some(claimed_send.id), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(blocked_send.status, "blocked");
    assert_eq!(blocked_send.attempts, 2);
    assert_eq!(
        blocked_send.payload.unwrap()["payload"],
        serde_json::Value::Null
    );
    assert_eq!(
        send_queue
            .latest_error_code(blocked_send.id)
            .await
            .unwrap()
            .as_deref(),
        Some("send_unconfirmed")
    );
    assert_eq!(blocked_send.mail_submission_started, Some(true));

    // A pre-upgrade claim with no phase is also never re-submitted.
    let legacy = send_queue
        .enqueue_with_payload(
            "mail.send",
            "nylas/acc-1/req-legacy",
            "legacy-mail-lease",
            due,
            3,
            Some(&send_payload),
        )
        .await
        .unwrap();
    let legacy_claim = send_queue.claim_mail_send(lease).await.unwrap().unwrap();
    assert_eq!(legacy_claim.id, legacy.job.id);
    sqlx::query("UPDATE facai.background_jobs SET mail_submission_started = NULL, lease_until = now() - interval '1 second' WHERE id = $1")
        .bind(legacy_claim.id)
        .execute(&db)
        .await
        .unwrap();
    assert!(send_queue.claim_mail_send(lease).await.unwrap().is_none());
    assert_eq!(
        send_queue
            .find_mail_send(Some(legacy_claim.id), None)
            .await
            .unwrap()
            .unwrap()
            .status,
        "blocked"
    );

    let key = "1700000000000.00000000-0000-0000-0000-000000000003";
    let mut retry_payload = send_payload;
    retry_payload["request_key"] = serde_json::json!(key);
    let pending = send_queue
        .enqueue_with_payload(
            "mail.send",
            "nylas/acc-1/req-3",
            key,
            due,
            3,
            Some(&retry_payload),
        )
        .await
        .unwrap();
    let first = send_queue.claim_mail_send(lease).await.unwrap().unwrap();
    assert_eq!(first.id, pending.job.id);
    assert!(
        send_queue
            .begin_mail_submission(first.id, first.lease_token.unwrap(), true)
            .await
            .unwrap()
    );
    send_queue
        .finish(
            first.id,
            first.lease_token.unwrap(),
            "failed",
            Some("provider_limit"),
            Some(due),
        )
        .await
        .unwrap();
    let second = send_queue.claim_mail_send(lease).await.unwrap().unwrap();
    assert_eq!(second.attempts, 2);
    assert_eq!(second.payload, Some(retry_payload));
    assert_eq!(
        send_queue
            .find_mail_send(Some(second.id), None)
            .await
            .unwrap()
            .unwrap()
            .mail_submission_started,
        Some(false)
    );
    assert_eq!(
        sqlx::query_scalar::<_, Option<chrono::DateTime<Utc>>>(
            "SELECT mail_evidence_next_at FROM facai.background_jobs WHERE id = $1"
        )
        .bind(second.id)
        .fetch_one(&db)
        .await
        .unwrap(),
        None
    );
    assert!(
        send_queue
            .begin_mail_submission(second.id, second.lease_token.unwrap(), true)
            .await
            .unwrap()
    );
    assert!(
        send_queue
            .record_mail_accept_with_followup(
                second.id,
                second.lease_token.unwrap(),
                "proof-1",
                Some("thread-1"),
                Some("mail_sent_archive_pending"),
                Some(&serde_json::json!({"send_job_id": second.id, "archive_target": {"thread":"thread-1"}})),
            )
            .await
            .unwrap()
    );
    let accepted = send_queue
        .find_mail_send(None, Some(key))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(accepted.id, second.id);
    assert_eq!(accepted.status, "succeeded");
    let metadata = accepted.payload.unwrap();
    assert_eq!(metadata["provider_message_id"], "proof-1");
    assert_eq!(metadata["request_key"], key);
    assert!(metadata.get("payload").is_none());
    assert!(send_queue.claim_mail_send(lease).await.unwrap().is_none());
    let followup = send_queue
        .claim_mail_followup(lease)
        .await
        .unwrap()
        .unwrap();
    send_queue
        .finish(
            followup.id,
            followup.lease_token.unwrap(),
            "failed",
            Some("provider_limit"),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        send_queue
            .latest_error_code(accepted.id)
            .await
            .unwrap()
            .as_deref(),
        Some("mail_sent_archive_failed")
    );
    assert!(
        send_queue
            .cancel_unsent_mail(accepted.id)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn late_retained_bounce_surfaces_old_send_for_its_original_owner() {
    let port = std::env::var("GETRICH_JOB_FIXTURE_PORT")
        .expect("use migration harness")
        .parse::<u16>()
        .unwrap();
    assert!(port > 1023 && port != 5432);
    let password = std::env::var("GETRICH_JOB_FIXTURE_PASSWORD").unwrap();
    assert_eq!(password.len(), 64);
    assert!(password.bytes().all(|b| b.is_ascii_hexdigit()));
    let db = open_url_pool(
        &format!("postgresql://facai_owner:{password}@127.0.0.1:{port}/facai"),
        3,
    )
    .await
    .unwrap();
    let app = "bounce-outbox-fixture";
    let grant = "bounce-outbox-grant";
    sqlx::query(
        "SELECT facai.upsert_local_nylas_binding($1,'us',$2,'sender@example.test','google')",
    )
    .bind(app)
    .bind(grant)
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "SELECT facai.write_local_mail_archive($1,'us',$2,
          jsonb_build_object('id','fixture-sent-id','thread_id','fixture-sent-thread',
             'date',extract(epoch FROM now())::bigint,'subject','Fixture only',
             'folders',jsonb_build_array('SENT')), clock_timestamp(), NULL)",
    )
    .bind(app)
    .bind(grant)
    .execute(&db)
    .await
    .unwrap();
    let id = Uuid::new_v4();
    let ws = getrich_db::jobs::SYSTEM_WORKSPACE_ID;
    sqlx::query("INSERT INTO facai.background_jobs
      (workspace_id,id,queue,job_type,status,subject_ref,dedupe_key,updated_at,payload)
      VALUES($1,$2,'mail_send','mail.send','succeeded','bounce fixture',$3,
        clock_timestamp()-interval '8 days',
        jsonb_build_object('owner_scope','original-owner','app_id',$4::text,'region','us','account_id',$5::text,
           'provider_message_id','fixture-sent-id','provider_thread_id','fixture-sent-thread'))")
      .bind(ws).bind(id).bind(id.to_string()).bind(app).bind(grant).execute(&db).await.unwrap();
    let queue = BackgroundJobQueue::new(db.clone(), ws, "mail_send").unwrap();
    assert!(
        queue
            .list_mail_send_history("original-owner", app, "us", grant, false)
            .await
            .unwrap()
            .0
            .is_empty()
    );
    sqlx::query("SELECT facai.record_nylas_hard_bounce($1,'us',$2,repeat('e',64),'fixture-sent-id',550::smallint)")
      .bind(app).bind(grant).execute(&db).await.unwrap();
    let (rows, truncated) = queue
        .list_mail_send_history("original-owner", app, "us", grant, true)
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert!(!truncated);
    assert_eq!(rows[0].id, id);
    assert_eq!(rows[0].bounce_smtp_code, Some(550));
    let expected_thread: Uuid = sqlx::query_scalar(
        "SELECT thread_id FROM facai.resolve_local_mail_conversation_target($1,'us',$2,'fixture-sent-thread')",
    )
    .bind(app)
    .bind(grant)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(rows[0].bounce_thread_id, Some(expected_thread));
    let legacy = queue
        .list_mail_send_history("original-owner", app, "us", grant, false)
        .await
        .unwrap()
        .0;
    assert_eq!(legacy[0].bounce_smtp_code, Some(550));
    assert!(legacy[0].bounce_conversation_id.is_none() && legacy[0].bounce_thread_id.is_none());
    assert!(rows[0].bounce_reported_at.unwrap() > rows[0].updated_at);
    assert_eq!(rows[0].status, "succeeded");
    for (owner, region, mailbox) in [
        ("another-owner", "us", grant),
        ("original-owner", "eu", grant),
        ("original-owner", "us", "wrong-grant"),
    ] {
        assert!(
            queue
                .list_mail_send_history(owner, app, region, mailbox, true)
                .await
                .unwrap()
                .0
                .is_empty()
        );
    }
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn mail_draft_admission_and_never_admitted_release_serialize() {
    use getrich_db::jobs::MailDraftSendSource;
    use serde_json::json;

    let port = std::env::var("GETRICH_JOB_FIXTURE_PORT")
        .expect("use scripts/check-db-migrations.sh")
        .parse::<u16>()
        .unwrap();
    let password = std::env::var("GETRICH_JOB_FIXTURE_PASSWORD").unwrap();
    assert_eq!(password.len(), 64);
    assert!(password.bytes().all(|b| b.is_ascii_hexdigit()));
    let db = open_url_pool(
        &format!("postgresql://facai_owner:{password}@127.0.0.1:{port}/facai"),
        6,
    )
    .await
    .unwrap();
    let workspace: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.workspaces (slug,name) VALUES ('draft-ownership-fixture','Draft ownership fixture') RETURNING id",
    ).fetch_one(&db).await.unwrap();
    let queue = BackgroundJobQueue::new(db, workspace, "mail_send").unwrap();
    let left = MailDraftSendSource {
        owner_scope: "a".repeat(64),
        app_id: "fixture-app".to_owned(),
        region: "us".to_owned(),
        grant_ref: "fixture-grant".to_owned(),
        local_draft_id: Uuid::from_u128(1),
        provider_draft_id: Some("shared-remote-draft".into()),
        provider_revision: Some("b".repeat(64)),
    };
    let right = MailDraftSendSource {
        local_draft_id: Uuid::from_u128(2),
        ..left.clone()
    };
    let body = json!({"owner_scope":left.owner_scope,"app_id":left.app_id,"region":left.region,"account_id":left.grant_ref,
        "payload":{"subject":"Fixture only","body":"Synthetic"}});
    let future = Utc::now() + Duration::minutes(1);
    let (a, b) = tokio::try_join!(
        queue.enqueue_mail_from_draft(&left, "nylas/fixture/left", "fixture-left", future, &body),
        queue.enqueue_mail_from_draft(
            &right,
            "nylas/fixture/right",
            "fixture-right",
            future,
            &body
        ),
    )
    .unwrap();
    assert_ne!(a.is_some(), b.is_some());
    let admitted = a.or(b).unwrap();
    assert!(admitted.created);

    let settled = queue
        .mail_draft_send_states(
            &left.owner_scope,
            &left.app_id,
            &left.region,
            &left.grant_ref,
            &[],
            &["shared-remote-draft".into()],
        )
        .await
        .unwrap();
    assert_eq!(settled.len(), 1);
    assert_eq!(settled[0].status, "pending");
    assert!(
        queue
            .cancel_unsent_mail(admitted.job.id)
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        queue
            .enqueue_mail_from_draft(
                &right,
                "nylas/fixture/after-cancel",
                "fixture-after-cancel",
                future,
                &body,
            )
            .await
            .unwrap()
            .unwrap()
            .created
    );

    let another = MailDraftSendSource {
        provider_draft_id: None,
        provider_revision: None,
        local_draft_id: Uuid::from_u128(3),
        ..left.clone()
    };
    let scope = json!({"owner_scope":left.owner_scope,"app_id":left.app_id,"region":left.region,"account_id":left.grant_ref});
    let (post, release) = tokio::try_join!(
        queue.enqueue_mail_from_draft(
            &another,
            "nylas/fixture/race",
            "fixture-race",
            future,
            &body
        ),
        queue.release_unadmitted_mail_send("nylas/fixture/race", "fixture-race", &scope),
    )
    .unwrap();
    let post = post.unwrap();
    assert_eq!(post.job.id, release.id);
    assert_eq!(post.created, release.status == "pending");
    assert_eq!(
        release
            .payload
            .as_ref()
            .and_then(|payload| payload["not_admitted"].as_bool()),
        (!post.created).then_some(true),
    );
}
