use chrono::{Duration, Utc};
use getrich_core::contracts::MailPreferencesPatch;
use getrich_core::task_contracts::{
    CreateTaskLinkInput, CreateTaskRequest, TaskActionType, TaskLinkEntityType, TaskOriginType,
    TaskPriority, TaskReminderJobPayload, TaskReminderPreset, TaskReminderStatus, TaskStatus,
    UpdateTaskRequest, UpdateTaskStatusRequest, UpsertTaskReminderInput,
};
use getrich_db::account::AccountMailPreferencesStore;
use getrich_db::pool::open_url_pool;
use getrich_db::tasks::{TaskListFilter, TaskStore, TaskStoreError};
use sqlx::Row;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn tasks_lifecycle_reminders_permissions_and_notifications_work_in_postgres() {
    let url = std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL")
        .expect("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL must be set");
    let pool = open_url_pool(&url, 5).await.expect("connect test pg pool");
    let store = TaskStore::new(pool.clone());
    let prefs_store = AccountMailPreferencesStore::new(pool.clone());

    let account_a = "tasks-test-a@example.com";
    let account_b = "tasks-test-b@example.com";

    // 1. Create task with idempotency key and link + reminder
    let due_at = Utc::now() + Duration::hours(2);
    let req = CreateTaskRequest {
        title: "回复 Willow Co. 报价".to_string(),
        description: Some("确认 500 件亚克力立牌单价".to_string()),
        status: None,
        priority: Some(TaskPriority::High),
        action_type: Some(TaskActionType::ReplyMail),
        origin_type: Some(TaskOriginType::Mail),
        assignee: Some(account_a.to_string()),
        customer_label: Some("Willow Co.".to_string()),
        order_ref: Some("PO-2026-88".to_string()),
        due_at: Some(due_at),
        due_has_time: Some(true),
        links: vec![CreateTaskLinkInput {
            entity_type: TaskLinkEntityType::MailThread,
            entity_ref: "11111111-1111-4111-8111-111111111111".to_string(),
            source_account_ref: Some("acc-1".to_string()),
            label: Some("Re: Inquiry".to_string()),
            subtitle: Some("olivia@willow.example".to_string()),
        }],
        reminder: Some(UpsertTaskReminderInput {
            preset: TaskReminderPreset::Before30m,
            remind_at: None,
            recipient_subject: None,
        }),
        idempotency_key: Some("idem-task-1".to_string()),
    };

    let created = store
        .create_task(account_a, &req)
        .await
        .expect("create task");
    let duplicate = store
        .create_task(account_a, &req)
        .await
        .expect("idempotent create");
    assert_eq!(created.id, duplicate.id);
    assert_eq!(created.version, 1);
    assert_eq!(created.links.len(), 1);
    let rem_v1 = created.reminder.clone().expect("reminder v1");
    assert_eq!(rem_v1.revision, 1);
    assert_eq!(rem_v1.status, TaskReminderStatus::Scheduled);

    // 2. Cross-account isolation
    assert!(matches!(
        store.get_task(account_b, created.id).await,
        Err(TaskStoreError::NotFound)
    ));
    let list_b = store
        .list_tasks(account_b, &TaskListFilter::default())
        .await
        .expect("list b");
    assert!(list_b.items.is_empty());

    // 3. Optimistic version conflict
    let stale_err = store
        .update_task(
            account_a,
            created.id,
            &UpdateTaskRequest {
                expected_version: 99,
                title: Some("冲突更新".to_string()),
                description: None,
                status: None,
                priority: None,
                action_type: None,
                assignee: None,
                customer_label: None,
                order_ref: None,
                due_at: None,
                due_has_time: None,
                reminder: None,
            },
        )
        .await;
    assert!(matches!(stale_err, Err(TaskStoreError::Conflict(_))));

    // 4. Updating due_at advances reminder revision & cancels old job
    let new_due = Utc::now() + Duration::hours(4);
    let updated = store
        .update_task(
            account_a,
            created.id,
            &UpdateTaskRequest {
                expected_version: 1,
                title: None,
                description: None,
                status: None,
                priority: None,
                action_type: None,
                assignee: None,
                customer_label: None,
                order_ref: None,
                due_at: Some(Some(new_due)),
                due_has_time: Some(true),
                reminder: None,
            },
        )
        .await
        .expect("update due_at");
    assert_eq!(updated.version, 2);
    let rem_v2 = updated.reminder.clone().expect("reminder v2");
    assert_eq!(rem_v2.revision, 2);
    assert_ne!(rem_v1.background_job_id, rem_v2.background_job_id);

    // Old revision payload must NOT trigger notification
    let old_trigger = store
        .trigger_due_reminder(&TaskReminderJobPayload {
            workspace_id: created.workspace_id,
            task_id: created.id,
            reminder_id: rem_v1.id,
            revision: 1,
            recipient_subject: account_a.to_string(),
        })
        .await
        .expect("stale reminder check");
    assert!(old_trigger.is_none());

    // Current revision triggers unified notification_events + notifications queue once
    let triggered_event = store
        .trigger_due_reminder(&TaskReminderJobPayload {
            workspace_id: created.workspace_id,
            task_id: created.id,
            reminder_id: rem_v2.id,
            revision: 2,
            recipient_subject: account_a.to_string(),
        })
        .await
        .expect("valid reminder trigger");
    assert!(triggered_event.is_some());

    // Re-running same payload is idempotent (returns None)
    let replay = store
        .trigger_due_reminder(&TaskReminderJobPayload {
            workspace_id: created.workspace_id,
            task_id: created.id,
            reminder_id: rem_v2.id,
            revision: 2,
            recipient_subject: account_a.to_string(),
        })
        .await
        .expect("replay reminder");
    assert!(replay.is_none());

    let ev_row =
        sqlx::query("SELECT kind, target_type FROM facai.notification_events WHERE id = $1")
            .bind(triggered_event.unwrap())
            .fetch_one(&pool)
            .await
            .expect("read notification event");
    let kind: String = ev_row.try_get("kind").unwrap();
    let target_type: String = ev_row.try_get("target_type").unwrap();
    assert_eq!(kind, "task_reminder");
    assert_eq!(target_type, "task_detail");

    // 5. Completing and reopening task
    let completed = store
        .update_status(
            account_a,
            created.id,
            &UpdateTaskStatusRequest {
                expected_version: 2,
                status: TaskStatus::Completed,
                reason: Some("已发报价".to_string()),
            },
        )
        .await
        .expect("complete task");
    assert_eq!(completed.status, TaskStatus::Completed);
    assert!(completed.completed_at.is_some());

    let reopened = store
        .update_status(
            account_a,
            created.id,
            &UpdateTaskStatusRequest {
                expected_version: completed.version,
                status: TaskStatus::InProgress,
                reason: None,
            },
        )
        .await
        .expect("reopen task");
    assert_eq!(reopened.status, TaskStatus::InProgress);
    assert!(reopened.completed_at.is_none());

    // 6. Task notification preference independent from mail notifications
    let updated_prefs = prefs_store
        .update(
            account_a,
            &MailPreferencesPatch {
                mail_notifications_enabled: Some(false),
                task_notifications_enabled: Some(true),
                ..Default::default()
            },
        )
        .await
        .expect("update task prefs");
    assert!(!updated_prefs.mail_notifications_enabled);
    assert!(updated_prefs.task_notifications_enabled);

    // 7. Exercise PATCH wire deserialization and persistence together.
    let rescheduled = store
        .upsert_reminder(
            account_a,
            created.id,
            &UpsertTaskReminderInput {
                preset: TaskReminderPreset::Before30m,
                remind_at: None,
                recipient_subject: None,
            },
        )
        .await
        .unwrap();
    let omitted: UpdateTaskRequest = serde_json::from_value(serde_json::json!({
        "expectedVersion": rescheduled.version
    }))
    .unwrap();
    let retained = store
        .update_task(account_a, created.id, &omitted)
        .await
        .unwrap();
    assert_eq!(retained.description, created.description);
    assert_eq!(retained.assignee, created.assignee);
    assert_eq!(retained.customer_label, created.customer_label);
    assert_eq!(retained.order_ref, created.order_ref);
    assert_eq!(retained.due_at, rescheduled.due_at);
    assert_eq!(
        retained.reminder.as_ref().unwrap().status,
        TaskReminderStatus::Scheduled
    );

    let cleared: UpdateTaskRequest = serde_json::from_value(serde_json::json!({
        "expectedVersion": retained.version,
        "description": null,
        "assignee": null,
        "customerLabel": null,
        "orderRef": null,
        "dueAt": null,
        "dueHasTime": false
    }))
    .unwrap();
    store
        .update_task(account_a, created.id, &cleared)
        .await
        .unwrap();
    let persisted = store.get_task(account_a, created.id).await.unwrap();
    assert!(persisted.description.is_none());
    assert!(persisted.assignee.is_none());
    assert!(persisted.customer_label.is_none());
    assert!(persisted.order_ref.is_none());
    assert!(persisted.due_at.is_none());
    assert!(!persisted.due_has_time);
    assert_eq!(
        persisted.reminder.as_ref().unwrap().status,
        TaskReminderStatus::Cancelled
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn task_due_date_filters_use_client_timezone_and_agree_with_summary() {
    let url = std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL").unwrap();
    let pool = open_url_pool(&url, 5).await.unwrap();
    let store = TaskStore::new(pool.clone());
    for offset in [-840, 0, 480, 840] {
        let subject = format!("task-timezone-{offset}@example.test");
        let workspace = store.resolve_workspace_id(&subject).await.unwrap();
        let now = Utc::now();
        let shift = Duration::minutes(i64::from(offset));
        let start = (now + shift)
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .unwrap()
            .and_utc()
            - shift;
        let end = start + Duration::days(1);
        for (title, due) in [
            ("previous-day", start - Duration::microseconds(1)),
            ("start-today", start),
            ("end-today", end - Duration::microseconds(1)),
            ("next-day", end),
        ] {
            sqlx::query(
                "INSERT INTO facai.tasks
                (workspace_id, account_subject, created_by, title, due_at, due_has_time)
                VALUES ($1,$2,$2,$3,$4,false)",
            )
            .bind(workspace)
            .bind(&subject)
            .bind(title)
            .bind(due)
            .execute(&pool)
            .await
            .unwrap();
        }
        let today = store
            .list_tasks(
                &subject,
                &TaskListFilter {
                    due_today: true,
                    tz_offset_minutes: offset,
                    limit: 100,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let names = today
            .items
            .iter()
            .map(|item| item.title.as_str())
            .collect::<std::collections::HashSet<_>>();
        assert_eq!(
            names,
            std::collections::HashSet::from(["start-today", "end-today"])
        );
        let overdue = store
            .list_tasks(
                &subject,
                &TaskListFilter {
                    overdue: true,
                    tz_offset_minutes: offset,
                    limit: 100,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(overdue.items.len(), 1);
        assert_eq!(overdue.items[0].title, "previous-day");
        let summary = store.summary(&subject, offset).await.unwrap();
        assert_eq!(summary.due_today_count, 2);
        assert_eq!(summary.overdue_count, 1);
        assert!(matches!(
            store
                .list_tasks(
                    &subject,
                    &TaskListFilter {
                        cursor: Some("not-a-cursor".to_string()),
                        ..Default::default()
                    }
                )
                .await,
            Err(TaskStoreError::Validation(_))
        ));
    }
}
