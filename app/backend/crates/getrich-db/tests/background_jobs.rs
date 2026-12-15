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
}
