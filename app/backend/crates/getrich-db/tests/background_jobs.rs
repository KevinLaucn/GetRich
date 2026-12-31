use chrono::{Duration, Utc};
use getrich_db::jobs::BackgroundJobQueue;
use getrich_db::pool::{DbError, open_url_pool};
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn scheduled_deadlines_are_checked_at_admission_and_after_lock_waits() {
    use getrich_core::contracts::scheduled_send::Change;
    use getrich_db::jobs::{JobTime, scheduled};
    let port: u16 = std::env::var("GETRICH_JOB_FIXTURE_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let password = std::env::var("GETRICH_JOB_FIXTURE_PASSWORD").unwrap();
    assert!(port > 1023 && port != 5432 && password.bytes().all(|b| b.is_ascii_hexdigit()));
    let db = open_url_pool(
        &format!("postgresql://facai_owner:{password}@127.0.0.1:{port}/facai"),
        4,
    )
    .await
    .unwrap();
    let ws: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.workspaces (slug,name) VALUES ('schedule-clock','Schedule clock') RETURNING id"
    ).fetch_one(&db).await.unwrap();
    let queue = BackgroundJobQueue::new(db.clone(), ws, "mail_send").unwrap();
    let kind = "mail.send";
    let meta = scheduled::metadata("fixture", serde_json::json!({}));
    let rev = meta["revision"].as_str().unwrap().parse().unwrap();
    let payload = serde_json::json!({"provider":"gmail", "scheduledSend":meta});
    let now = || {
        sqlx::query_scalar::<_, chrono::DateTime<Utc>>("SELECT clock_timestamp()").fetch_one(&db)
    };
    let due = now().await.unwrap() + Duration::seconds(1);
    let job = queue
        .enqueue_with_payload(kind, "mail/test", "waiting", due, 5, Some(&payload))
        .await
        .unwrap()
        .job;
    let plain = serde_json::json!({"provider":"gmail"});
    let ordinary = queue
        .enqueue_with_payload(
            kind,
            "mail/undo",
            "ordinary",
            due + Duration::milliseconds(10),
            5,
            Some(&plain),
        )
        .await
        .unwrap()
        .job;
    assert!(ordinary.run_at_in_future);
    let mut lock = db.begin().await.unwrap();
    sqlx::query("SELECT id FROM facai.background_jobs WHERE id IN ($1, $2) FOR UPDATE")
        .bind(job.id)
        .bind(ordinary.id)
        .fetch_all(&mut *lock)
        .await
        .unwrap();
    assert!(now().await.unwrap() < due);
    let (cancel, move_later, undo, ()) = tokio::join!(
        queue.change_scheduled_send(kind, "fixture", job.id, rev, Change::Cancel),
        queue.change_scheduled_send(
            kind,
            "fixture",
            job.id,
            rev,
            Change::Reschedule(due + Duration::hours(1))
        ),
        queue.cancel_unsent_mail(ordinary.id),
        async {
            sqlx::query("SELECT pg_sleep(GREATEST(0, extract(epoch FROM $1::timestamptz - clock_timestamp())) + 0.05)")
                .bind(due).execute(&mut *lock).await.unwrap();
            lock.commit().await.unwrap();
        }
    );
    assert!(
        !cancel.unwrap() && !move_later.unwrap(),
        "late change after row lock"
    );
    assert!(undo.unwrap().is_none(), "ordinary undo after deadline");
    assert!(
        !queue
            .find_mail_send(Some(ordinary.id), None)
            .await
            .unwrap()
            .unwrap()
            .run_at_in_future
    );
    let claimed = queue.claim_mail_send(120_000).await.unwrap().unwrap();
    assert_eq!(claimed.id, job.id);
    assert_eq!(claimed.run_at, due);
    for (key, at) in [("late", due), ("distant", due + Duration::days(366))] {
        let result = queue
            .enqueue_with_payload(kind, "mail/test", key, at, 5, Some(&payload))
            .await;
        assert!(
            matches!(result, Err(DbError::Sqlx(sqlx::Error::Database(ref err)))
            if err.constraint() == Some("scheduled_send_window")),
            "unexpected admission: {result:?}"
        );
        assert!(
            queue
                .find_mail_send(None, Some(key))
                .await
                .unwrap()
                .is_none()
        );
    }
    for (key, delay) in [("now", 0), ("undo", 30)] {
        let wait = Duration::seconds(i64::from(delay));
        let earliest = now().await.unwrap() + wait;
        let job = queue
            .enqueue_with_payload(
                kind,
                "mail/test",
                key,
                JobTime::AfterSeconds(delay),
                5,
                Some(&plain),
            )
            .await
            .unwrap()
            .job;
        let latest = now().await.unwrap() + wait;
        assert!((earliest..=latest).contains(&job.run_at));
        assert_eq!(job.run_at_in_future, delay != 0);
    }
}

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
    // Once possibly submitted with evidence supported, an expired lease enters read-only
    // reconciliation ('pending' with mail_submission_started still true) and never permits another POST.
    assert_eq!(expire_send(requeued.id).await.unwrap().rows_affected(), 1);
    assert!(send_queue.claim_mail_send(lease).await.unwrap().is_none());
    let reconciling_send = send_queue
        .find_mail_send(Some(claimed_send.id), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reconciling_send.status, "pending");
    assert_eq!(reconciling_send.attempts, 2);
    assert_eq!(reconciling_send.mail_submission_started, Some(true));
    assert_eq!(
        send_queue
            .latest_error_code(reconciling_send.id)
            .await
            .unwrap()
            .as_deref(),
        Some("lease_expired_reconciling")
    );

    // Without sent evidence support, an expired post-submission lease immediately blocks.
    let no_evidence = send_queue
        .enqueue_with_payload(
            "mail.send",
            "gmail/acc-1/req-no-evidence",
            "req-no-evidence",
            due,
            6,
            Some(&send_payload),
        )
        .await
        .unwrap();
    let claimed_no_ev = send_queue.claim_mail_send(lease).await.unwrap().unwrap();
    assert_eq!(claimed_no_ev.id, no_evidence.job.id);
    assert!(
        send_queue
            .begin_mail_submission(claimed_no_ev.id, claimed_no_ev.lease_token.unwrap(), false)
            .await
            .unwrap()
    );
    assert_eq!(
        expire_send(claimed_no_ev.id).await.unwrap().rows_affected(),
        1
    );
    assert!(send_queue.claim_mail_send(lease).await.unwrap().is_none());
    let blocked_send = send_queue
        .find_mail_send(Some(claimed_no_ev.id), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(blocked_send.status, "blocked");
    assert_eq!(blocked_send.attempts, 1);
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
    sqlx::query(
        "INSERT INTO facai.mail_delivery_failures
           (workspace_id, account_id, provider_message_id, event_digest, smtp_code, failure_kind)
         SELECT workspace_id, account_id, 'fixture-sent-id', repeat('e', 64), 550::smallint, 'permanent'
         FROM facai.local_tracking_account($1, 'us', $2)",
    )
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

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn gmail_send_fence_commits_phase_and_recovers_without_reopening_submit() {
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
    // Separate workspace avoids stealing claims from other queue fixtures.
    let workspace: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.workspaces (slug, name)
         VALUES ('gmail-fence-fixture','Gmail fence fixture') RETURNING id",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    let queue = BackgroundJobQueue::new(db.clone(), workspace, "mail_send").unwrap();
    let payload = serde_json::json!({
        "provider": "gmail", "submissionPhase": "pending", "rawMimeB64": "RklYVFVSRQ"
    });
    let due = Utc::now() - Duration::seconds(1);
    let lease_ms = 120_000;
    let job = queue
        .enqueue_with_payload(
            "mail.send",
            "fixture-1",
            "gmail-crash",
            due,
            4,
            Some(&payload),
        )
        .await
        .unwrap()
        .job;
    let claim = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
    assert_eq!(claim.id, job.id);
    let token = claim.lease_token.unwrap();
    assert!(
        queue
            .begin_mail_submission(job.id, token, true)
            .await
            .unwrap()
    );
    // Verify persisted state immediately after begin, before the caller can
    // write any other state or send a byte to Gmail.
    let persisted = queue
        .find_mail_send(Some(job.id), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted.mail_submission_started, Some(true));
    assert_eq!(persisted.payload.unwrap()["submissionPhase"], "submitting");

    // Simulate process loss by expiring only its actual claimed lease.
    sqlx::query("UPDATE facai.background_jobs SET lease_until = clock_timestamp()-interval '1 second', mail_evidence_next_at = clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND id=$2")
        .bind(workspace).bind(job.id).execute(&db).await.unwrap();
    let recovered = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
    assert_eq!(recovered.id, job.id);
    assert_eq!(recovered.mail_submission_started, Some(true));
    assert_eq!(recovered.payload.unwrap()["submissionPhase"], "submitting");
    let recovered_token = recovered.lease_token.unwrap();
    assert_ne!(token, recovered_token);
    assert_eq!(
        queue
            .mail_submission_may_have_started(job.id, recovered_token)
            .await
            .unwrap(),
        Some(true)
    );
    assert!(
        !queue
            .begin_mail_submission(job.id, recovered_token, true)
            .await
            .unwrap()
    );
    queue
        .finish(
            job.id,
            recovered_token,
            "failed",
            Some("provider_unavailable"),
            None,
        )
        .await
        .unwrap();
    let blocked = queue
        .find_mail_send(Some(job.id), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(blocked.status, "blocked");
    assert!(blocked.payload.unwrap().get("rawMimeB64").is_none());
    assert_eq!(
        queue.latest_error_code(job.id).await.unwrap().as_deref(),
        Some("send_unconfirmed")
    );

    // Only an explicit rejection can reset a submitting fence and preserve
    // the exact envelope for another attempt. Terminal rejection is definitely
    // failed, not an ambiguous send; its MIME is removed.
    let retry = queue
        .enqueue_with_payload(
            "mail.send",
            "fixture-2",
            "gmail-rejection",
            due,
            4,
            Some(&payload),
        )
        .await
        .unwrap()
        .job;
    let claim = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
    assert_eq!(claim.id, retry.id);
    let token = claim.lease_token.unwrap();
    assert!(
        queue
            .begin_mail_submission(retry.id, token, true)
            .await
            .unwrap()
    );
    assert!(
        queue
            .finish_gmail_rejection(retry.id, token, "provider_limit", Some(due))
            .await
            .unwrap()
    );
    let recovered = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
    assert_eq!(recovered.id, retry.id);
    assert_eq!(recovered.mail_submission_started, Some(false));
    assert_eq!(recovered.payload, Some(payload.clone()));
    let token = recovered.lease_token.unwrap();
    assert!(
        queue
            .begin_mail_submission(retry.id, token, true)
            .await
            .unwrap()
    );
    assert!(
        queue
            .finish_gmail_rejection(retry.id, token, "invalid_mail_input", None)
            .await
            .unwrap()
    );
    let failed = queue
        .find_mail_send(Some(retry.id), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failed.status, "failed");
    assert_eq!(failed.mail_submission_started, Some(false));
    assert!(failed.payload.unwrap().get("rawMimeB64").is_none());

    // Lease expiry at the attempt limit may not transform a potentially
    // accepted mail into an ordinary failure that invites another send.
    let last = queue
        .enqueue_with_payload(
            "mail.send",
            "fixture-3",
            "gmail-exhausted",
            due,
            1,
            Some(&payload),
        )
        .await
        .unwrap()
        .job;
    let claim = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
    assert_eq!(claim.id, last.id);
    assert!(
        queue
            .begin_mail_submission(last.id, claim.lease_token.unwrap(), true)
            .await
            .unwrap()
    );
    sqlx::query("UPDATE facai.background_jobs SET lease_until = clock_timestamp()-interval '1 second', mail_evidence_next_at = clock_timestamp()-interval '1 second' WHERE workspace_id=$1 AND id=$2")
        .bind(workspace).bind(last.id).execute(&db).await.unwrap();
    assert!(queue.claim_mail_send(lease_ms).await.unwrap().is_none());
    let blocked = queue
        .find_mail_send(Some(last.id), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(blocked.status, "blocked");
    assert!(blocked.payload.unwrap().get("rawMimeB64").is_none());
    assert_eq!(
        queue.latest_error_code(last.id).await.unwrap().as_deref(),
        Some("send_unconfirmed")
    );
    // Sent proof and archive intent commit together; a retry of the archive
    // cannot reopen the original send or make it failed.
    let send = queue
        .enqueue_with_payload(
            "mail.send",
            "fixture-4",
            "gmail-archive",
            due,
            4,
            Some(&payload),
        )
        .await
        .unwrap()
        .job;
    let claim = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
    let token = claim.lease_token.unwrap();
    assert_eq!(claim.id, send.id);
    assert!(
        queue
            .begin_mail_submission(send.id, token, true)
            .await
            .unwrap()
    );
    let followup_payload =
        serde_json::json!({"send_job_id":send.id,"archive_target":{"message_ids":["frozen-1"]}});
    assert!(
        queue
            .record_mail_accept_with_followup(
                send.id,
                token,
                "sent-proof",
                None,
                Some("mail_sent_archive_pending"),
                Some(&followup_payload)
            )
            .await
            .unwrap()
    );
    let followup = queue.claim_mail_followup(lease_ms).await.unwrap().unwrap();
    assert_eq!(followup.payload, Some(followup_payload.clone()));
    queue
        .finish(
            followup.id,
            followup.lease_token.unwrap(),
            "failed",
            Some("provider_limit"),
            Some(due),
        )
        .await
        .unwrap();
    assert!(queue.claim_mail_send(lease_ms).await.unwrap().is_none());
    assert_eq!(
        queue
            .find_mail_send(Some(send.id), None)
            .await
            .unwrap()
            .unwrap()
            .status,
        "succeeded"
    );
    assert_eq!(
        queue.latest_error_code(send.id).await.unwrap().as_deref(),
        Some("mail_sent_archive_pending")
    );
    let retry = queue.claim_mail_followup(lease_ms).await.unwrap().unwrap();
    assert_eq!(retry.id, followup.id);
    assert_eq!(retry.payload, Some(followup_payload));
    queue
        .finish(
            retry.id,
            retry.lease_token.unwrap(),
            "succeeded",
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(queue.latest_error_code(send.id).await.unwrap(), None);
    assert!(queue.claim_mail_send(lease_ms).await.unwrap().is_none());

    // Long read-back recovery has a budget independent of the preflight
    // attempts, and the fence still forbids a second external POST.
    let long_payload = serde_json::json!({"provider":"gmail","submissionPhase":"pending",
        "rawMimeB64":"RklYVFVSRQ","accountGrant":"long-mailbox","queryErrorCount":0});
    let long = queue
        .enqueue_with_payload(
            "mail.send",
            "long",
            "long-window",
            due,
            1,
            Some(&long_payload),
        )
        .await
        .unwrap()
        .job;
    let claim = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
    let token = claim.lease_token.unwrap();
    assert!(
        queue
            .begin_mail_submission(long.id, token, true)
            .await
            .unwrap()
    );
    for _ in 0..24 {
        let claim = queue
            .find_mail_send(Some(long.id), None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(claim.status, "running");
        // find_mail_send returns the active lease, including during read-back.
        let lease = claim.lease_token.unwrap();
        queue
            .finish(long.id, lease, "failed", Some("provider_limit"), Some(due))
            .await
            .unwrap();
        let recovered = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
        assert_eq!(recovered.id, long.id);
        assert!(
            !queue
                .begin_mail_submission(long.id, recovered.lease_token.unwrap(), true)
                .await
                .unwrap()
        );
    }
    let claim = queue
        .find_mail_send(Some(long.id), None)
        .await
        .unwrap()
        .unwrap();
    let projection = serde_json::json!({"account_id":"long-mailbox","message_id":"sent-late"});
    assert!(
        queue
            .record_mail_accept_with_followups(
                long.id,
                claim.lease_token.unwrap(),
                "sent-late",
                None,
                None,
                None,
                Some(&projection)
            )
            .await
            .unwrap()
    );
    let work = queue.claim_mail_followup(lease_ms).await.unwrap().unwrap();
    assert_eq!(work.kind, "mail.send_projection");
    assert_eq!(work.payload, Some(projection));
    queue
        .finish(
            work.id,
            work.lease_token.unwrap(),
            "failed",
            Some("provider_unavailable"),
            Some(due),
        )
        .await
        .unwrap();
    assert_eq!(
        queue
            .find_mail_send(Some(long.id), None)
            .await
            .unwrap()
            .unwrap()
            .status,
        "succeeded"
    );
    let retry = queue.claim_mail_followup(lease_ms).await.unwrap().unwrap();
    assert_eq!(retry.id, work.id);
    queue
        .finish(
            retry.id,
            retry.lease_token.unwrap(),
            "succeeded",
            None,
            None,
        )
        .await
        .unwrap();
    for (key, mailbox) in [
        ("fair-a1", "fair-a"),
        ("fair-a2", "fair-a"),
        ("fair-b1", "fair-b"),
    ] {
        let body = serde_json::json!({"provider":"gmail","submissionPhase":"pending","accountGrant":mailbox});
        queue
            .enqueue_with_payload("mail.send", key, key, due, 5, Some(&body))
            .await
            .unwrap();
    }
    let (first, second) = tokio::join!(
        queue.claim_mail_send(lease_ms),
        queue.claim_mail_send(lease_ms)
    );
    let first = first.unwrap().unwrap();
    let second = second.unwrap().unwrap();
    assert_ne!(
        first.payload.as_ref().unwrap()["accountGrant"],
        second.payload.as_ref().unwrap()["accountGrant"]
    );
    assert!(queue.claim_mail_send(lease_ms).await.unwrap().is_none());
    for claimed in [first, second] {
        queue
            .finish(
                claimed.id,
                claimed.lease_token.unwrap(),
                "failed",
                Some("provider_not_found"),
                None,
            )
            .await
            .unwrap();
    }
    let rest = queue.claim_mail_send(lease_ms).await.unwrap().unwrap();
    queue
        .finish(
            rest.id,
            rest.lease_token.unwrap(),
            "failed",
            Some("provider_not_found"),
            None,
        )
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn mail_mutations_resume_exact_cursor_and_preserve_mailbox_order() {
    let port: u16 = std::env::var("GETRICH_JOB_FIXTURE_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let password = std::env::var("GETRICH_JOB_FIXTURE_PASSWORD").unwrap();
    let db = open_url_pool(
        &format!("postgresql://facai_owner:{password}@127.0.0.1:{port}/facai"),
        4,
    )
    .await
    .unwrap();
    // Queue claims select any ready job in a workspace. The terminal-notice
    // fixture uses SYSTEM_WORKSPACE_ID and briefly creates a pending mutation
    // before marking it failed, so sharing that workspace races parallel CI.
    let workspace: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.workspaces (slug, name)
         VALUES ('mail-mutation-order-fixture','Mail mutation order fixture') RETURNING id",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    let queue = BackgroundJobQueue::new(db.clone(), workspace, "mail_mutations").unwrap();
    let a = Uuid::new_v4().to_string();
    let b = Uuid::new_v4().to_string();
    let payload = serde_json::json!({"nextStep":0,"steps":[{"kind":"trash","id":"first","trashed":true},{"kind":"trash","id":"second","trashed":true}]});
    let key = || Uuid::new_v4().to_string();
    // These are already-due jobs with distinct, ordered deadlines. Do not
    // assume the host clock and the PostgreSQL container agree to the ms.
    let start = Utc::now() - Duration::seconds(5);
    let due = |offset| start + Duration::milliseconds(offset);
    let first = queue
        .enqueue_with_payload("mail.mutate", &a, &key(), due(0), 4, Some(&payload))
        .await
        .unwrap()
        .job;
    let other = queue
        .enqueue_with_payload("mail.mutate", &a, &key(), due(1), 4, Some(&payload))
        .await
        .unwrap()
        .job;
    let unrelated = queue
        .enqueue_with_payload("mail.mutate", &b, &key(), due(2), 4, Some(&payload))
        .await
        .unwrap()
        .job;
    let claimed = queue
        .claim(&["mail.mutate"], 120_000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claimed.id, first.id);
    assert!(
        queue
            .checkpoint_mail_mutation(claimed.id, claimed.lease_token.unwrap(), 1, 0)
            .await
            .unwrap()
    );
    let duplicated = queue
        .enqueue_mail_mutation(&a, &key(), &payload)
        .await
        .unwrap();
    assert_eq!(duplicated.id, first.id);
    let claimed_b = queue
        .claim(&["mail.mutate"], 120_000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claimed_b.id, unrelated.id);
    assert!(
        queue
            .claim(&["mail.mutate"], 120_000)
            .await
            .unwrap()
            .is_none()
    );
    sqlx::query("UPDATE facai.background_jobs SET lease_until=clock_timestamp()-interval '1 sec' WHERE id=$1").bind(first.id).execute(&db).await.unwrap();
    let recovered = queue
        .claim(&["mail.mutate"], 120_000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.id, first.id);
    assert_eq!(recovered.payload.as_ref().unwrap()["nextStep"], 1);
    assert!(
        !queue
            .checkpoint_mail_mutation(first.id, claimed.lease_token.unwrap(), 2, 0)
            .await
            .unwrap()
    );
    queue
        .finish(
            first.id,
            recovered.lease_token.unwrap(),
            "succeeded",
            None,
            None,
        )
        .await
        .unwrap()
        .unwrap();
    let next = queue
        .claim(&["mail.mutate"], 120_000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(next.id, other.id);
    queue
        .finish(next.id, next.lease_token.unwrap(), "succeeded", None, None)
        .await
        .unwrap()
        .unwrap();
    queue
        .finish(
            claimed_b.id,
            claimed_b.lease_token.unwrap(),
            "succeeded",
            None,
            None,
        )
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn terminal_mail_mutation_notice_is_owner_scoped_and_deduplicated() {
    use getrich_db::notifications::{NewNotificationEvent, UnifiedNotificationStore};
    let port: u16 = std::env::var("GETRICH_JOB_FIXTURE_PORT")
        .unwrap()
        .parse()
        .unwrap();
    let password = std::env::var("GETRICH_JOB_FIXTURE_PASSWORD").unwrap();
    let db = open_url_pool(
        &format!("postgresql://facai_owner:{password}@127.0.0.1:{port}/facai"),
        4,
    )
    .await
    .unwrap();
    let workspace = getrich_db::jobs::SYSTEM_WORKSPACE_ID;
    let queue = BackgroundJobQueue::new(db.clone(), workspace, "mail_mutations").unwrap();
    let notices = UnifiedNotificationStore::new(db.clone());
    let owner = Uuid::new_v4().to_string();
    let thread = Uuid::new_v4();
    let job = queue.enqueue_with_payload("mail.mutate", &Uuid::new_v4().to_string(), &Uuid::new_v4().to_string(),
        Utc::now(), 4, Some(&serde_json::json!({"ownerScope":owner,"threadRef":thread,"nextStep":1,"failedSteps":1,"steps":[]}))).await.unwrap().job;
    // Simulate a terminal background result after the HTTP response has gone.
    sqlx::query("UPDATE facai.background_jobs SET status='failed' WHERE workspace_id=$1 AND id=$2")
        .bind(workspace)
        .bind(job.id)
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        notices
            .enqueue_mail_mutation_failure_notices("other-owner", |_, _| panic!("wrong owner"))
            .await
            .unwrap(),
        0
    );
    let build = |id: Uuid, target: Option<Uuid>| {
        assert_eq!(id, job.id);
        assert_eq!(target, Some(thread));
        NewNotificationEvent {
            event_key: format!("mail_health:mutation_failed:{id}"),
            kind: "mail_new".into(),
            workspace_scope: "fixture".into(),
            recipient_subject: "fixture-owner".into(),
            source_account_id: "system".into(),
            channel: None,
            target_type: "mail_thread".into(),
            target_payload: serde_json::json!({"path":"/app/mail"}),
            sender_label: None,
            title_label: None,
            preview_snippet: None,
        }
    };
    assert_eq!(
        notices
            .enqueue_mail_mutation_failure_notices(&owner, &build)
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        notices
            .enqueue_mail_mutation_failure_notices(&owner, &build)
            .await
            .unwrap(),
        0
    );
    let key = format!("mail_health:mutation_failed:{}", job.id);
    let event_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM facai.notification_events WHERE event_key=$1")
            .bind(&key)
            .fetch_one(&db)
            .await
            .unwrap();
    let delivery_count: i64 = sqlx::query_scalar("SELECT count(*) FROM facai.background_jobs WHERE workspace_id=$1 AND queue='notifications' AND dedupe_key=$2")
        .bind(workspace).bind(&key).fetch_one(&db).await.unwrap();
    assert_eq!((event_count, delivery_count), (1, 1));
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn mail_mutation_receipts_are_scoped_and_unrelated_backoff_does_not_block() {
    let port = std::env::var("GETRICH_JOB_FIXTURE_PORT").unwrap();
    let password = std::env::var("GETRICH_JOB_FIXTURE_PASSWORD").unwrap();
    let db = open_url_pool(
        &format!("postgresql://facai_owner:{password}@127.0.0.1:{port}/facai"),
        4,
    )
    .await
    .unwrap();
    let workspace: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.workspaces (slug, name)
         VALUES ('mail-mutation-receipt-fixture','Mail mutation receipts') RETURNING id",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    let queue = BackgroundJobQueue::new(db.clone(), workspace, "mail_mutations").unwrap();
    let account = Uuid::new_v4();
    let wrong_account = Uuid::new_v4();
    let owner = "fixture-owner";
    let thread = Uuid::new_v4().to_string();
    let different_thread = Uuid::new_v4().to_string();
    let make = |thread: &str, id: &str| {
        serde_json::json!({
            "workspaceId": workspace, "accountId": account, "ownerScope": owner,
            "threadRef": thread, "nextStep":0,
            "steps":[{"kind":"trash","id":id,"trashed":true}]
        })
    };
    let started: chrono::DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&db)
        .await
        .unwrap();
    let first = queue
        .enqueue_mail_mutation(
            &account.to_string(),
            &Uuid::new_v4().to_string(),
            &make(&thread, "first"),
        )
        .await
        .unwrap();
    let admitted: chrono::DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&db)
        .await
        .unwrap();
    assert!(first.run_at >= started && first.run_at <= admitted);
    assert_eq!(
        queue
            .mail_mutation_status_for_owner(first.id, owner, workspace, account)
            .await
            .unwrap()
            .unwrap()
            .0,
        "pending"
    );
    assert!(
        queue
            .mail_mutation_status_for_owner(first.id, "wrong", workspace, account)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        queue
            .mail_mutation_status_for_owner(first.id, owner, workspace, wrong_account)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        queue
            .mail_mutation_status_for_owner(first.id, owner, Uuid::new_v4(), account)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        queue
            .has_pending_mail_mutation_targets(
                &account.to_string(),
                &thread,
                &["first".into()],
                "folder",
                started
            )
            .await
            .unwrap()
    );
    assert!(
        queue
            .has_pending_mail_mutation_targets(
                &account.to_string(),
                &different_thread,
                &["first".into()],
                "folder",
                started
            )
            .await
            .unwrap()
    );
    assert!(
        !queue
            .has_pending_mail_mutation_targets(
                &account.to_string(),
                &thread,
                &["first".into()],
                "read",
                started
            )
            .await
            .unwrap()
    );
    assert!(
        !queue
            .has_pending_mail_mutation_targets(
                &account.to_string(),
                &different_thread,
                &["second".into()],
                "folder",
                started
            )
            .await
            .unwrap()
    );
    let claimed = queue
        .claim(&["mail.mutate"], 120_000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claimed.id, first.id);
    let second = queue
        .enqueue_mail_mutation(
            &account.to_string(),
            &Uuid::new_v4().to_string(),
            &make(&different_thread, "second"),
        )
        .await
        .unwrap();
    assert!(
        queue
            .claim(&["mail.mutate"], 120_000)
            .await
            .unwrap()
            .is_none()
    );
    queue
        .finish(
            first.id,
            claimed.lease_token.unwrap(),
            "failed",
            Some("provider_unavailable"),
            Some(Utc::now() + Duration::minutes(2)),
        )
        .await
        .unwrap()
        .unwrap();
    let after_backoff = queue
        .claim(&["mail.mutate"], 120_000)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(after_backoff.id, second.id);
    queue
        .finish(
            second.id,
            after_backoff.lease_token.unwrap(),
            "succeeded",
            None,
            None,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        queue
            .mail_mutation_status_for_owner(second.id, owner, workspace, account)
            .await
            .unwrap()
            .unwrap()
            .0,
        "succeeded"
    );
    // A job committed after planner start still fences stale label targets.
    assert!(
        queue
            .has_pending_mail_mutation_targets(
                &account.to_string(),
                &different_thread,
                &["second".into()],
                "folder",
                started
            )
            .await
            .unwrap()
    );
    let fresh: chrono::DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&db)
        .await
        .unwrap();
    assert!(
        !queue
            .has_pending_mail_mutation_targets(
                &account.to_string(),
                &different_thread,
                &["second".into()],
                "folder",
                fresh
            )
            .await
            .unwrap()
    );
}

#[tokio::test]
#[ignore = "requires the disposable PostgreSQL fixture from scripts/check-db-migrations.sh"]
async fn immutable_send_receipt_survives_stale_worker_overwrite_and_recovers_blocked_job() {
    let port = std::env::var("GETRICH_JOB_FIXTURE_PORT")
        .expect("use scripts/check-db-migrations.sh")
        .parse::<u16>()
        .unwrap();
    let password = std::env::var("GETRICH_JOB_FIXTURE_PASSWORD").unwrap();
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
    let mailbox_id = Uuid::new_v4();
    let send_queue = BackgroundJobQueue::new(db.clone(), workspace, "mail_send").unwrap();
    let due = Utc::now() - Duration::seconds(5);
    let initial_payload = serde_json::json!({
        "provider": "gmail",
        "app_id": "client-1",
        "region": "google",
        "account_id": "grant-race",
        "accountGrant": "grant-race",
        "accountUuid": mailbox_id,
        "authGeneration": 1,
        "requestKey": "req-race-1",
        "contentDigest": "digest-race-1",
        "rfcMessageId": "submit-1@getrich.mail",
        "rawMimeB64": "SGVsbG8=",
        "submissionPhase": "pending",
        "reconcileAttempt": 0
    });
    let enqueued = send_queue
        .enqueue_with_payload(
            "mail.send",
            "gmail/grant-race/req-race-1",
            "req-race-1",
            due,
            6,
            Some(&initial_payload),
        )
        .await
        .unwrap();

    // Worker A claims and begins submission.
    let worker_a = send_queue.claim_mail_send(120_000).await.unwrap().unwrap();
    assert_eq!(worker_a.id, enqueued.job.id);
    assert!(
        send_queue
            .begin_mail_submission(worker_a.id, worker_a.lease_token.unwrap(), true)
            .await
            .unwrap()
    );

    // Worker A's lease expires; reclaim transitions it to reconciling, and once
    // due, Worker B claims a stale snapshot without gmailMessageId.
    sqlx::query("UPDATE facai.background_jobs SET lease_until = clock_timestamp() - interval '5 seconds' WHERE id = $1")
        .bind(worker_a.id)
        .execute(&db)
        .await
        .unwrap();
    assert!(send_queue.claim_mail_send(120_000).await.unwrap().is_none());
    sqlx::query("UPDATE facai.background_jobs SET next_run_at = clock_timestamp() - interval '1 second' WHERE id = $1")
        .bind(worker_a.id)
        .execute(&db)
        .await
        .unwrap();
    let worker_b = send_queue.claim_mail_send(120_000).await.unwrap().unwrap();
    assert_eq!(worker_b.id, worker_a.id);
    assert_ne!(worker_b.lease_token, worker_a.lease_token);
    let mut stale_b_payload = worker_b.payload.clone().unwrap();
    stale_b_payload["reconcileAttempt"] = serde_json::json!(1);

    // Hold transaction A open after recording the receipt. B must wait for
    // the job row before inspecting the ledger, not read an absent receipt first.
    let mut receipt_tx = db.begin().await.unwrap();
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT facai.record_gmail_send_receipt_fenced($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
        )
        .bind(workspace)
        .bind(worker_a.id)
        .bind(workspace)
        .bind(mailbox_id)
        .bind(1_i32)
        .bind("grant-race")
        .bind("digest-race-1")
        .bind("gmail-msg-real-1")
        .bind("gmail-thr-real-1")
        .bind("rewritten-by-google@mail.gmail.com")
        .fetch_one(&mut *receipt_tx)
        .await
        .unwrap()
    );
    let worker_b_id = worker_b.id;
    let worker_b_lease = worker_b.lease_token.unwrap();
    let stale_write =
        send_queue.persist_gmail_send_job_payload(worker_b_id, worker_b_lease, &stale_b_payload);
    tokio::pin!(stale_write);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(200), &mut stale_write)
            .await
            .is_err(),
        "B must wait for A's row lock"
    );
    receipt_tx.commit().await.unwrap();
    assert!(stale_write.await.unwrap());

    // Verify immutable receipt and merged payload were NOT erased by Worker B's stale snapshot.
    let receipt = send_queue
        .read_gmail_send_receipt(worker_a.id)
        .await
        .unwrap()
        .expect("immutable receipt must remain intact");
    assert_eq!(receipt.0, "gmail-msg-real-1");
    assert_eq!(receipt.1.as_deref(), Some("gmail-thr-real-1"));
    assert_eq!(
        receipt.2.as_deref(),
        Some("rewritten-by-google@mail.gmail.com")
    );

    let reloaded = send_queue
        .find_mail_send(Some(worker_a.id), None)
        .await
        .unwrap()
        .unwrap();
    let p = reloaded.payload.unwrap();
    assert_eq!(p["gmailMessageId"], "gmail-msg-real-1");
    assert_eq!(p["gmailRfcMessageId"], "rewritten-by-google@mail.gmail.com");
    assert_eq!(p["submissionPhase"], "accepted");
    assert!(p.get("rawMimeB64").is_none());

    // Stale B tries its final blocked transition before observing A's late
    // receipt. It must schedule exactly one new read-only reconciliation.
    let recovered = send_queue
        .finish(
            worker_b.id,
            worker_b.lease_token.unwrap(),
            "blocked",
            Some("send_unconfirmed"),
            None,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recovered.status, "pending");
    let next = send_queue.claim_mail_send(120_000).await.unwrap().unwrap();
    assert_eq!(next.id, worker_a.id);
    assert_eq!(next.mail_submission_started, Some(true));
    let exhausted = send_queue
        .finish(
            next.id,
            next.lease_token.unwrap(),
            "blocked",
            Some("send_unconfirmed"),
            None,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(exhausted.status, "blocked");
    // Replay does not create unlimited opportunities or allow conflicting IDs.
    assert!(
        send_queue
            .record_gmail_send_receipt_fenced(
                next.id,
                workspace,
                mailbox_id,
                1,
                "grant-race",
                "digest-race-1",
                "gmail-msg-real-1",
                Some("gmail-thr-real-1"),
                None
            )
            .await
            .unwrap()
    );
    assert!(
        !send_queue
            .record_gmail_send_receipt_fenced(
                next.id,
                workspace,
                mailbox_id,
                1,
                "grant-race",
                "digest-race-1",
                "gmail-msg-real-1",
                Some("gmail-thr-real-1"),
                Some("conflict@example.test")
            )
            .await
            .unwrap()
    );
    assert_eq!(
        send_queue
            .find_mail_send(Some(next.id), None)
            .await
            .unwrap()
            .unwrap()
            .status,
        "blocked"
    );
    // RFC enrichment must be idempotent, and may not attach a different
    // identity/accepted message or overwrite previously authoritative RFC ID.
    sqlx::query("UPDATE facai.background_jobs SET status='succeeded' WHERE id=$1")
        .bind(next.id)
        .execute(&db)
        .await
        .unwrap();
    assert!(
        send_queue
            .record_gmail_send_rfc_id(
                next.id,
                "gmail-msg-real-1",
                "rewritten-by-google@mail.gmail.com",
                workspace,
                mailbox_id,
                1,
                "grant-race"
            )
            .await
            .unwrap()
    );
    assert!(
        !send_queue
            .record_gmail_send_rfc_id(
                next.id,
                "gmail-msg-real-1",
                "rewritten-by-google@mail.gmail.com",
                workspace,
                mailbox_id,
                2,
                "grant-race"
            )
            .await
            .unwrap()
    );
    assert!(
        !send_queue
            .record_gmail_send_rfc_id(
                next.id,
                "gmail-msg-real-1",
                "conflict@example.test",
                workspace,
                mailbox_id,
                1,
                "grant-race"
            )
            .await
            .unwrap()
    );
}
