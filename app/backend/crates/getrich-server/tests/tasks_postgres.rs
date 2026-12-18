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
}
