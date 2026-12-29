use getrich_core::contracts::{
    CrmBulkPatchRequest, CrmClassificationCreateRequest, CrmFileUploadRequest, CrmIdentityInput,
    CrmIdentityKey, CrmImportClassificationItem, CrmImportRecordItem, CrmImportSnapshotRequest,
    CrmLinkIdentitiesRequest, CrmRecordCreateRequest, CrmRecordPatchRequest, CrmTaskCreateRequest,
    CrmTaskPatchRequest,
};
use getrich_db::crm::{CrmError, CrmStore};
use getrich_db::pool::open_url_pool;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn crm_sources_are_atomic_scoped_and_keep_integration_history() {
    use getrich_core::contracts::{CrmManualSource, CrmSaveSourcesRequest};
    let pool = open_url_pool(&std::env::var("GETRICH_CRM_TEST_DB_URL").unwrap(), 5)
        .await
        .unwrap();
    let store = CrmStore::new(pool.clone());
    let subject = "crm-sources@example.test";
    let manual = || async {
        store
            .read_snapshot(subject)
            .await
            .unwrap()
            .sources
            .into_iter()
            .filter(|s| s.integration.is_none())
            .map(|s| CrmManualSource {
                id: Some(s.id),
                name: s.name,
            })
            .collect::<Vec<_>>()
    };
    let initial = manual().await;
    let mut add = CrmSaveSourcesRequest {
        previous: initial.clone(),
        items: initial.clone(),
    };
    for name in ["展会 A", "展会 B"] {
        add.items.push(CrmManualSource {
            id: None,
            name: name.into(),
        });
    }
    store.save_sources(subject, &add).await.unwrap();
    assert!(
        matches!(store.save_sources(subject,&add).await,Err(CrmError::Conflict(code)) if code=="sources_changed")
    );
    let saved = manual().await;
    let id = saved.last().unwrap().id.as_deref().unwrap();
    let source = Uuid::parse_str(id).unwrap();
    assert!(matches!(
        store
            .delete_classification("other@example.test", "source", source)
            .await,
        Err(CrmError::NotFound)
    ));
    let mut change = CrmSaveSourcesRequest {
        previous: saved.clone(),
        items: saved.clone(),
    };
    let start = initial.len();
    change.items[start..].reverse();
    change.items[start].name = "展会 A".into();
    assert!(
        matches!(store.save_sources(subject,&change).await,Err(CrmError::Conflict(code)) if code=="classification_name_duplicate")
    );
    assert_eq!(manual().await, saved);
    change.items[start].name = "展会 C".into();
    store.save_sources(subject, &change).await.unwrap();
    assert_eq!(manual().await, change.items);
    let customer = serde_json::from_value(
        serde_json::json!({"type":"contact","name":"来源测试","sourceId":id}),
    )
    .unwrap();
    assert!(matches!(
        store.create_record("other@example.test", &customer).await,
        Err(CrmError::InvalidInput(_))
    ));
    store.create_record(subject, &customer).await.unwrap();
    let mut remove = CrmSaveSourcesRequest {
        previous: change.items.clone(),
        items: initial,
    };
    assert!(
        matches!(store.save_sources(subject,&remove).await,Err(CrmError::Conflict(code)) if code=="classification_in_use")
    );
    remove.items.push(change.items[start].clone());
    store.save_sources(subject, &remove).await.unwrap();
    assert_eq!(manual().await, remove.items);
    let admin = store.for_catalog(true, [("instagram".into(), vec!["@studio".into()])].into());
    let active = admin
        .read_snapshot(subject)
        .await
        .unwrap()
        .sources
        .into_iter()
        .find(|s| s.code == "instagram")
        .unwrap();
    assert!(
        matches!(admin.delete_classification(subject,"source",Uuid::parse_str(&active.id).unwrap()).await,Err(CrmError::Conflict(code)) if code=="source_read_only")
    );

    // Exercise the legacy archived-preset repair with a conflicting custom name,
    // isolated from other test cases in an uncommitted transaction.
    let mut tx = pool.begin().await.unwrap();
    let (workspace, old_id): (Uuid, Uuid) = sqlx::query_as(
        "UPDATE facai.crm_sources SET archived_at=now() WHERE code='instagram' RETURNING workspace_id, id"
    ).fetch_one(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO facai.crm_sources(workspace_id,code,name) VALUES($1,'legacy_custom','Instagram')")
        .bind(workspace).execute(&mut *tx).await.unwrap();
    sqlx::raw_sql(include_str!(
        "../../../migrations/0176_crm_integration_sources.sql"
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    let restored: String = sqlx::query_scalar(
        "SELECT name FROM facai.crm_sources WHERE id=$1 AND archived_at IS NULL",
    )
    .bind(old_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(restored, "Instagram（集成）");
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn crm_postgres_migration_permissions_identities_tasks_files_and_import() {
    let db_url = std::env::var("GETRICH_CRM_TEST_DB_URL")
        .or_else(|_| std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL"))
        .expect("GETRICH_CRM_TEST_DB_URL or GETRICH_PROVIDER_SETTINGS_TEST_DB_URL must be set");
    let pool = open_url_pool(&db_url, 5).await.expect("open fixture pool");
    let store = CrmStore::new(pool.clone());
    let subject = "crm-pg-test@example.test";

    let level = store
        .create_classification(
            subject,
            &CrmClassificationCreateRequest {
                kind: "level".to_string(),
                name: "核心大客户".to_string(),
            },
        )
        .await
        .expect("create crm level");

    let company = store
        .create_record(
            subject,
            &CrmRecordCreateRequest {
                record_type: "company".to_string(),
                name: "测试包装有限公司".to_string(),
                contact: Some("hi@pack.example.test".to_string()),
                company_id: None,
                source_id: None,
                level_id: Some(level.id.clone()),
                status: Some("老客户".to_string()),
                owner: Some(subject.to_string()),
                note: Some("公司初始备注".to_string()),
                region_label: Some("华东".to_string()),
                starred: Some(true),
                identities: None,
            },
        )
        .await
        .expect("create company");

    let contact = store
        .create_record(
            subject,
            &CrmRecordCreateRequest {
                record_type: "contact".to_string(),
                name: "张测试".to_string(),
                contact: Some("Zhang@Example.Test".to_string()),
                company_id: Some(company.id.clone()),
                source_id: None,
                level_id: Some(level.id.clone()),
                status: None,
                owner: None,
                note: None,
                region_label: None,
                starred: None,
                identities: None,
            },
        )
        .await
        .expect("create contact");
    let response = store.search_records(subject, "包装有限公司").await.unwrap();
    assert_eq!(response.items.len(), 2); // Also matches the contact's company name.
    assert_eq!(response.items[0].id, contact.id);
    assert_eq!(response.items[1].record_type, "company");
    let by_email = store
        .search_records(subject, "ZHANG@example.test")
        .await
        .unwrap();
    assert_eq!(by_email.items[0].id, contact.id);
    let by_id = store.search_records(subject, &company.id).await.unwrap();
    assert_eq!(by_id.items[0].id, company.id);
    assert!(
        store
            .search_records("other@example.test", &company.id)
            .await
            .unwrap()
            .items
            .is_empty()
    );
    assert!(
        store
            .search_records(subject, "%")
            .await
            .unwrap()
            .items
            .is_empty()
    );
    assert!(
        store
            .search_records(subject, "")
            .await
            .unwrap()
            .items
            .is_empty()
    );
    assert!(matches!(
        store.search_records(subject, &"界".repeat(129)).await,
        Err(CrmError::InvalidInput(_))
    ));
    let hit = serde_json::to_value(&response.items[0]).unwrap();
    assert_eq!(hit.as_object().unwrap().len(), 3);
    assert_eq!(contact.identities.len(), 1);
    assert_eq!(contact.identities[0].channel, "email");
    assert_eq!(contact.identities[0].external_value, "zhang@example.test");

    // Add second channel identity and verify conflict lookup on a second contact.
    let added = store
        .add_identity(
            subject,
            &contact.id,
            &CrmIdentityInput {
                channel: "whatsapp".to_string(),
                identity_scope: None,
                integration_account_id: None,
                external_value: "+1 (212) 555-0199".to_string(),
                display_name: None,
                is_primary: Some(false),
                link_source: Some("manual".to_string()),
            },
        )
        .await
        .expect("add whatsapp identity");
    assert_eq!(added.identity.external_value, "+12125550199");

    // Regression: directly supplied UUIDs previously bypassed owner checks
    // and let another authenticated account mutate the contact's identities.
    let foreign_subject = "crm-foreign-actor@example.test";
    let identity_id = Uuid::parse_str(&added.identity.id).unwrap();
    assert!(matches!(
        store
            .add_identity(
                foreign_subject,
                &contact.id,
                &CrmIdentityInput {
                    channel: "email".to_string(),
                    identity_scope: None,
                    integration_account_id: None,
                    external_value: "unauthorized@example.test".to_string(),
                    display_name: None,
                    is_primary: Some(true),
                    link_source: Some("manual".to_string()),
                }
            )
            .await,
        Err(CrmError::NotFound)
    ));
    assert!(matches!(
        store
            .remove_identity(foreign_subject, &contact.id, identity_id)
            .await,
        Err(CrmError::NotFound)
    ));
    assert!(matches!(
        store
            .set_primary_identity(foreign_subject, &contact.id, identity_id)
            .await,
        Err(CrmError::NotFound)
    ));
    let owned_detail = store
        .read_detail(subject, "contact", &contact.id)
        .await
        .unwrap();
    assert_eq!(owned_detail.record.identities.len(), 2);
    assert!(
        owned_detail
            .record
            .identities
            .iter()
            .any(|i| i.id == added.identity.id)
    );
    assert!(
        !owned_detail
            .record
            .identities
            .iter()
            .any(|i| i.external_value == "unauthorized@example.test")
    );

    let contact2 = store
        .create_record(
            subject,
            &CrmRecordCreateRequest {
                record_type: "contact".to_string(),
                name: "李冲突".to_string(),
                contact: Some("+1 212 555 0199".to_string()),
                company_id: None,
                source_id: None,
                level_id: None,
                status: None,
                owner: None,
                note: None,
                region_label: None,
                starred: None,
                identities: None,
            },
        )
        .await
        .expect("create second contact");
    let lookup = store
        .lookup_identity(subject, "whatsapp", "+1 212 555 0199")
        .await
        .expect("lookup conflict");
    assert!(lookup.has_conflict);
    assert_eq!(lookup.exact_contact_id, None);
    assert_eq!(lookup.matches.len(), 2);
    assert!(lookup.record.is_none());

    let scoped = CrmIdentityInput {
        channel: "whatsapp".into(),
        identity_scope: Some("zernio:connection-a".into()),
        integration_account_id: Some("connection-a".into()),
        external_value: "peer-A123".into(),
        display_name: None,
        is_primary: Some(false),
        link_source: Some("chat".into()),
    };
    store
        .add_identity(subject, &contact.id, &scoped)
        .await
        .unwrap();
    for (peer, account, expected) in [
        ("peer-A123", "connection-a", true),
        ("peer-a123", "connection-a", false),
        ("peer-A123", "connection-b", false),
    ] {
        let found = store
            .lookup_scoped_identity(subject, "whatsapp", peer, "zernio:connection-a", account)
            .await
            .unwrap();
        assert_eq!(found.record.is_some(), expected);
        if let Some(rec) = found.record {
            assert_eq!(rec.id, contact.id);
            assert!(rec.identities.iter().any(|i| i.external_value == peer));
        }
    }

    // Never pick a conflicting contact, reuse a peer across scopes, or leak another owner's match.
    let key = |peer: &str, account: &str| CrmIdentityKey {
        channel: "whatsapp".into(),
        external_value: peer.into(),
        identity_scope: (!account.is_empty()).then(|| format!("zernio:{account}")),
        integration_account_id: (!account.is_empty()).then(|| account.into()),
    };
    let batch = [
        key("+1 212 555 0199", ""),
        key("peer-A123", "connection-a"),
        key("peer-a123", "connection-a"),
        key("peer-A123", "connection-b"),
        key("peer-A123", "connection-a"),
    ];
    let matches = store
        .resolve_identities(subject, &batch)
        .await
        .unwrap()
        .matches;
    assert_eq!(matches.iter().map(|m| m.index).collect::<Vec<_>>(), [1, 4]);
    assert!(
        matches
            .iter()
            .all(|m| m.contact_id == contact.id && m.name == contact.name)
    );
    assert!(
        store
            .resolve_identities(foreign_subject, &batch)
            .await
            .unwrap()
            .matches
            .is_empty()
    );

    // Optimistic concurrency conflict check.
    let updated = store
        .patch_record(
            subject,
            "contact",
            &contact.id,
            &CrmRecordPatchRequest {
                name: None,
                contact: None,
                company_id: None,
                source_id: None,
                level_id: None,
                status: None,
                owner: None,
                note: Some(Some("新备注".to_string())),
                region_label: None,
                starred: None,
                expected_updated_at: Some(contact.updated_at.clone()),
            },
        )
        .await
        .expect("patch contact");
    let stale_err = store
        .patch_record(
            subject,
            "contact",
            &contact.id,
            &CrmRecordPatchRequest {
                name: Some("旧表单覆盖".to_string()),
                contact: None,
                company_id: None,
                source_id: None,
                level_id: None,
                status: None,
                owner: None,
                note: None,
                region_label: None,
                starred: None,
                expected_updated_at: Some(contact.updated_at.clone()),
            },
        )
        .await
        .expect_err("stale expected_updated_at must conflict");
    assert!(matches!(stale_err, CrmError::Conflict(_)));
    assert_eq!(updated.note.as_deref(), Some("新备注"));

    // Bulk patch.
    let bulk = store
        .bulk_patch(
            subject,
            &CrmBulkPatchRequest {
                kind: "contact".to_string(),
                ids: vec![contact.id.clone(), contact2.id.clone()],
                owner: Some(Some(subject.to_string())),
                source_id: None,
                level_id: None,
            },
        )
        .await
        .expect("bulk patch");
    assert_eq!(bulk.updated_count, 2);

    // Tasks CRUD.
    let task = store
        .create_task(
            subject,
            &CrmTaskCreateRequest {
                contact_id: Some(contact.id.clone()),
                company_id: None,
                title: "核对打样尺寸".to_string(),
                description: None,
                assignee: Some(subject.to_string()),
                due_at: None,
                target_type: None,
                target_id: None,
            },
        )
        .await
        .expect("create task");
    let pending = store.read_snapshot(subject).await.unwrap();
    let linked = pending
        .contacts
        .iter()
        .find(|r| r.id == contact.id)
        .unwrap();
    assert_eq!(linked.has_pending_task, Some(true));
    assert!(
        pending
            .companies
            .iter()
            .all(|r| r.has_pending_task == Some(false))
    );
    assert!(
        store
            .read_snapshot("other@example.test")
            .await
            .unwrap()
            .contacts
            .iter()
            .all(|r| r.id != contact.id)
    );
    let task_uuid = Uuid::parse_str(&task.id).expect("task uuid");
    let patched_task = store
        .patch_task(
            subject,
            task_uuid,
            &CrmTaskPatchRequest {
                title: None,
                description: None,
                assignee: None,
                due_at: None,
                completed: Some(true),
            },
        )
        .await
        .expect("complete task");
    assert!(patched_task.completed_at.is_some());
    let completed = store.read_snapshot(subject).await.unwrap();
    let linked = completed
        .contacts
        .iter()
        .find(|r| r.id == contact.id)
        .unwrap();
    assert_eq!(linked.has_pending_task, Some(false));
    store
        .delete_task(subject, task_uuid)
        .await
        .expect("delete task");

    // Regression: records after the TaskStore's 100-row page cap must still
    // appear; the status filter must be applied before paging, not after it.
    let task_store = getrich_db::tasks::TaskStore::new(pool.clone());
    let workspace_id = task_store.resolve_workspace_id(subject).await.unwrap();
    let mut created = 0;
    for target in [100, 200, 1000] {
        sqlx::query(
            "WITH new_tasks AS (
                 INSERT INTO facai.tasks (workspace_id, account_subject, created_by, title, status,
                                          completed_at, updated_at)
                 SELECT $1, $2, $2, 'bulk CRM regression ' || n,
                        CASE WHEN n % 2 = 0 THEN 'completed' ELSE 'not_started' END,
                        CASE WHEN n % 2 = 0 THEN now() ELSE NULL END,
                        now() + n * interval '1 second'
                 FROM generate_series($3::int + 1, $4::int) n
                 RETURNING id
             )
             INSERT INTO facai.task_links (workspace_id, task_id, entity_type, entity_ref)
             SELECT $1, id, link_type, link_ref
             FROM new_tasks CROSS JOIN
                  (VALUES ('contact', $5::text), ('customer', $6::text)) links(link_type, link_ref)",
        )
        .bind(workspace_id)
        .bind(subject)
        .bind(created)
        .bind(target)
        .bind(&contact.id)
        .bind(&company.id)
        .execute(&pool)
        .await
        .unwrap();
        created = target;
        for (status, expected) in [
            (None, target),
            (Some("pending"), target / 2),
            (Some("completed"), target / 2),
        ] {
            let result = store
                .list_tasks(subject, Some(&contact.id), Some(&company.id), status)
                .await
                .unwrap();
            assert_eq!(result.total_count, i64::from(target));
            assert_eq!(result.pending_count, i64::from(target / 2));
            assert_eq!(result.tasks.len(), expected as usize);
            let ids = result
                .tasks
                .iter()
                .map(|t| &t.id)
                .collect::<std::collections::HashSet<_>>();
            assert_eq!(ids.len(), expected as usize);
            // New clients request bounded pages, with the same total/pending
            // counts on every page irrespective of selected status.
            let mut cursor = None;
            let mut paged_ids = std::collections::HashSet::new();
            loop {
                let page = store
                    .list_tasks_page(
                        subject,
                        Some(&contact.id),
                        Some(&company.id),
                        status,
                        Some(50),
                        cursor.as_deref(),
                    )
                    .await
                    .unwrap();
                assert_eq!(page.total_count, i64::from(target));
                assert_eq!(page.pending_count, i64::from(target / 2));
                assert!(page.tasks.len() <= 50);
                for task in page.tasks {
                    assert!(paged_ids.insert(task.id), "duplicate task in pagination");
                }
                if page.next_cursor.is_none() {
                    break;
                }
                assert_ne!(page.next_cursor, cursor);
                cursor = page.next_cursor;
            }
            assert_eq!(paged_ids.len(), expected as usize);
        }
    }
    let detail = store
        .read_detail(subject, "contact", &contact.id)
        .await
        .unwrap();
    assert_eq!(detail.recent_tasks.len(), 5);
    assert_eq!(detail.pending_task_count, 500);
    assert_eq!(
        detail.record.company.as_deref(),
        Some(company.name.as_str())
    );
    assert!(detail.company_contacts.iter().all(|c| c.id != contact2.id));
    assert!(detail.company_contacts.iter().all(|c| c.id != contact.id));
    let company_detail = store
        .read_detail(subject, "company", &company.id)
        .await
        .unwrap();
    assert_eq!(company_detail.record.contact_count, Some(1));
    assert_eq!(company_detail.company_contacts.len(), 1);
    // Both relation predicates must match the same task, and cancelled tasks
    // with both relations must still be excluded.
    sqlx::query(
        "WITH extra AS (
            INSERT INTO facai.tasks (workspace_id, account_subject, created_by, title, status, cancelled_at)
            VALUES ($1,$2,$2,'wrong company','not_started',NULL),
                   ($1,$2,$2,'cancelled both','cancelled',now())
            RETURNING id,title
        )
        INSERT INTO facai.task_links (workspace_id, task_id, entity_type, entity_ref)
        SELECT $1,id,'contact',$3 FROM extra
        UNION ALL
        SELECT $1,id,'customer',CASE WHEN title='wrong company' THEN 'other-company' ELSE $4 END FROM extra",
    ).bind(workspace_id).bind(subject).bind(&contact.id).bind(&company.id)
    .execute(&pool).await.unwrap();
    let page = store
        .list_tasks_page(
            subject,
            Some(&contact.id),
            Some(&company.id),
            None,
            Some(50),
            None,
        )
        .await
        .unwrap();
    assert_eq!(page.total_count, 1000);
    assert_eq!(page.pending_count, 500);
    assert!(
        page.tasks
            .iter()
            .all(|task| task.title.starts_with("bulk CRM regression "))
    );
    assert!(matches!(
        store
            .list_tasks_page(
                "other@example.test",
                Some(&contact.id),
                Some(&company.id),
                None,
                Some(50),
                None
            )
            .await,
        Err(CrmError::NotFound)
    ));

    // Files upload, blob read, and delete.
    let uploaded = store
        .upload_file(
            subject,
            &CrmFileUploadRequest {
                contact_id: Some(contact.id.clone()),
                company_id: None,
                filename: "spec.txt".to_string(),
                mime_type: "text/plain".to_string(),
                content_base64: "SGVsbG8gQ1JN".to_string(),
            },
        )
        .await
        .expect("upload file");
    let file_uuid = Uuid::parse_str(&uploaded.id).expect("file uuid");
    let (fname, _, bytes) = store
        .read_file_blob(subject, file_uuid)
        .await
        .expect("read blob");
    assert_eq!(fname, "spec.txt");
    assert_eq!(bytes, b"Hello CRM");
    store
        .delete_file(subject, file_uuid)
        .await
        .expect("delete file");

    // Idempotent browser snapshot import.
    let import_req = CrmImportSnapshotRequest {
        sources: vec![CrmImportClassificationItem {
            id: "s-imp".to_string(),
            name: "导入渠道".to_string(),
        }],
        levels: vec![],
        companies: vec![CrmImportRecordItem {
            id: "legacy-co-1".to_string(),
            record_type: "company".to_string(),
            name: "旧浏览器公司".to_string(),
            status: None,
            contact: None,
            company_id: None,
            source_id: Some("s-imp".to_string()),
            level_id: None,
            owner: None,
            note: None,
        }],
        contacts: vec![CrmImportRecordItem {
            id: "legacy-r-1".to_string(),
            record_type: "contact".to_string(),
            name: "旧浏览器联系人".to_string(),
            status: None,
            contact: Some("legacy@example.test".to_string()),
            company_id: Some("legacy-co-1".to_string()),
            source_id: Some("s-imp".to_string()),
            level_id: None,
            owner: None,
            note: None,
        }],
    };
    let first = store
        .import_snapshot(subject, &import_req)
        .await
        .expect("first import");
    assert_eq!(first.imported_companies, 1);
    assert_eq!(first.imported_contacts, 1);
    let second = store
        .import_snapshot(subject, &import_req)
        .await
        .expect("idempotent second import");
    assert_eq!(second.imported_companies, 0);
    assert_eq!(second.imported_contacts, 0);

    // A different hand-entered contact must survive detaching the old primary.
    let manual = serde_json::from_value(serde_json::json!({"contact":"new@example.test"})).unwrap();
    let revised = store
        .patch_record(subject, "contact", &contact.id, &manual)
        .await
        .unwrap();
    let primary = revised.identities.iter().find(|i| i.is_primary).unwrap();
    store
        .remove_identity(subject, &contact.id, Uuid::parse_str(&primary.id).unwrap())
        .await
        .unwrap();
    let after = store
        .read_detail(subject, "contact", &contact.id)
        .await
        .unwrap();
    assert_eq!(after.record.contact.as_deref(), Some("new@example.test"));
    assert_eq!(after.record.identities.len(), revised.identities.len() - 1);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn crm_mail_projections_are_accessible_to_app_role_but_scoped_to_owned_record_and_shared_gmail()
 {
    let app = open_url_pool(
        &std::env::var("GETRICH_CRM_TEST_DB_URL")
            .or_else(|_| std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL"))
            .unwrap(),
        5,
    )
    .await
    .unwrap();
    let owner = open_url_pool(
        &std::env::var("GETRICH_CRM_OWNER_DB_URL")
            .or_else(|_| std::env::var("GETRICH_PROVIDER_SETTINGS_OWNER_DB_URL"))
            .unwrap(),
        2,
    )
    .await
    .unwrap();
    let store = CrmStore::new(app.clone());
    let subject = "crm-mail-scope@example.test";
    let matching_email = "crm-matching-address@example.test";
    let record = store
        .create_record(
            subject,
            &CrmRecordCreateRequest {
                record_type: "contact".to_string(),
                name: "CRM mail fixture".to_string(),
                contact: Some(matching_email.to_string()),
                company_id: None,
                source_id: None,
                level_id: None,
                status: None,
                owner: None,
                note: None,
                region_label: None,
                starred: None,
                identities: None,
            },
        )
        .await
        .unwrap();
    let record_id = Uuid::parse_str(&record.id).unwrap();
    let ws: Uuid = sqlx::query_scalar("SELECT id FROM facai.workspaces WHERE slug='studio'")
        .fetch_one(&owner)
        .await
        .unwrap();
    let owner_id: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.users(auth_subject,display_name)
        VALUES('crm-private-mail-owner-fixture','private fixture') RETURNING id",
    )
    .fetch_one(&owner)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO facai.workspace_members(workspace_id,user_id,role) VALUES($1,$2,'member')",
    )
    .bind(ws)
    .bind(owner_id)
    .execute(&owner)
    .await
    .unwrap();

    for (tag, connector, visibility, disconnected, related) in [
        ("shared-match", "gmail", "workspace", false, true),
        ("shared-unrelated", "gmail", "workspace", false, false),
        ("private-match", "gmail", "private", false, true),
        ("disconnected-match", "gmail", "workspace", true, true),
        ("legacy-match", "nylas", "workspace", false, true),
    ] {
        let account: Uuid = sqlx::query_scalar(
            "INSERT INTO facai.mail_accounts(workspace_id,owner_user_id,address,provider,connector,
                    grant_id,visibility,provider_application_id,provider_region,disconnected_at)
             VALUES($1,$2,$3,'google',$4,$5,$6,'crm-fixture',$7,CASE WHEN $8 THEN now() ELSE NULL END)
             RETURNING id",
        ).bind(ws)
         .bind((visibility == "private").then_some(owner_id))
         .bind(format!("{tag}@example.test"))
         .bind(connector)
         .bind(format!("crm-fixture-{tag}"))
         .bind(visibility).bind(if connector == "gmail" {"google"} else {"us"})
         .bind(disconnected).fetch_one(&owner).await.unwrap();
        let thread: Uuid = sqlx::query_scalar(
            "INSERT INTO facai.mail_threads(workspace_id,account_id,external_id,subject,last_activity_at)
             VALUES($1,$2,$3,$4,now()) RETURNING id")
            .bind(ws).bind(account).bind(format!("thread-{tag}")).bind(tag)
            .fetch_one(&owner).await.unwrap();
        let message: Uuid = sqlx::query_scalar(
            "INSERT INTO facai.mail_messages(workspace_id,account_id,thread_id,external_id,
                                    message_at,subject,snippet,unread,starred)
             VALUES($1,$2,$3,$4,now(),$5,'fixture preview',true,false) RETURNING id",
        )
        .bind(ws)
        .bind(account)
        .bind(thread)
        .bind(format!("message-{tag}"))
        .bind(tag)
        .fetch_one(&owner)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO facai.mail_message_participants(workspace_id,account_id,message_id,address_type,address)
             VALUES($1,$2,$3,'from',$4)")
            .bind(ws).bind(account).bind(message)
            .bind(if related {matching_email} else {"unrelated@example.test"})
            .execute(&owner).await.unwrap();
        sqlx::query(
            "INSERT INTO facai.mail_message_participants(workspace_id,account_id,message_id,address_type,address,display_name)
             VALUES ($1,$2,$3,'cc',$4,'Contact picker'), ($1,$2,$3,'bcc','hidden@example.test','Contact picker'),
                    ($1,$2,$3,'to',$5,'Contact picker'), ($1,$2,$3,'cc','alias@example.test','Contact picker')",
        )
        .bind(ws)
        .bind(account)
        .bind(message)
        .bind(format!("peer-{tag}@example.test"))
        .bind(format!("{tag}@example.test"))
        .execute(&owner)
        .await
        .unwrap();
        sqlx::query("UPDATE facai.mail_accounts SET send_aliases = ARRAY['Alias@example.test'] WHERE id = $1")
            .bind(account)
            .execute(&owner)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO facai.mail_attachments(workspace_id,message_id,external_id,filename,mime_type,byte_size,is_inline)
             VALUES($1,$2,'attachment','fixture.pdf','application/pdf',12,false),
                   ($1,$2,'inline','inline.png','image/png',10,true)")
            .bind(ws).bind(message).execute(&owner).await.unwrap();
    }

    // App role remains unable to read any raw mail rows.
    assert!(
        sqlx::query("SELECT id FROM facai.mail_threads LIMIT 1")
            .fetch_all(&app)
            .await
            .is_err()
    );
    assert!(
        sqlx::query("SELECT external_id FROM facai.mail_attachments LIMIT 1")
            .fetch_all(&app)
            .await
            .is_err()
    );

    let mail = store
        .list_contact_mail(subject, "contact", &record.id, None, None, None, 50)
        .await
        .unwrap();
    assert_eq!(mail.total_count, 1);
    assert_eq!(mail.threads.len(), 1);
    assert_eq!(mail.threads[0].account_id, "crm-fixture-shared-match");
    assert_eq!(mail.threads[0].thread.subject, "shared-match");
    let local = Uuid::parse_str(&mail.threads[0].thread.id).unwrap();
    let by_email = store
        .list_address_mail(subject, local, matching_email, None, 5)
        .await
        .unwrap();
    assert_eq!(by_email.total_count, 1);
    assert!(by_email.threads[0].thread.snippet.is_empty());
    assert_eq!(
        store
            .list_address_mail(subject, local, "unrelated@example.test", None, 5)
            .await
            .unwrap()
            .total_count,
        0
    );
    assert_eq!(
        store
            .list_address_mail(subject, Uuid::new_v4(), matching_email, None, 5)
            .await
            .unwrap()
            .total_count,
        0
    );
    let files = store
        .list_files(subject, "contact", &record.id, None, None, None, &[])
        .await
        .unwrap();
    assert_eq!(files.total_count, 1);
    assert_eq!(files.files[0].filename, "fixture.pdf");
    assert_eq!(
        files.files[0].account_id.as_deref(),
        Some("crm-fixture-shared-match")
    );
    let detail = store
        .read_detail(subject, "contact", &record.id)
        .await
        .unwrap();
    assert_eq!(detail.mail_count, 1);
    assert_eq!(detail.file_count, 1);

    let account: Uuid = sqlx::query_scalar("SELECT account_id FROM facai.mail_threads WHERE id=$1")
        .bind(local)
        .fetch_one(&owner)
        .await
        .unwrap();
    let other: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.mail_threads(workspace_id,account_id,external_id,subject,last_activity_at)
         VALUES($1,$2,'contact-thread-b','second',now()) RETURNING id")
        .bind(ws).bind(account).fetch_one(&owner).await.unwrap();
    sqlx::query(
        "WITH inserted AS (
           INSERT INTO facai.mail_messages(workspace_id,account_id,thread_id,external_id,message_at,subject)
           VALUES($1,$2,$3,'contact-message-b',now(),'second') RETURNING id)
         INSERT INTO facai.mail_message_participants(workspace_id,account_id,message_id,address_type,address)
         SELECT $1,$2,id,'to',$4 FROM inserted")
        .bind(ws).bind(account).bind(other).bind(matching_email).execute(&owner).await.unwrap();
    let first = store
        .list_address_mail(subject, local, matching_email, None, 1)
        .await
        .unwrap();
    assert_eq!(first.total_count, 2);
    let next = store
        .list_address_mail(
            subject,
            local,
            matching_email,
            first.next_cursor.as_deref(),
            1,
        )
        .await
        .unwrap();
    assert_ne!(next.threads[0].thread.id, first.threads[0].thread.id);
    let merged: Uuid = sqlx::query_scalar(
        "INSERT INTO facai.mail_conversations(workspace_id,account_id,custom_subject)
         VALUES($1,$2,'combined') RETURNING id",
    )
    .bind(ws)
    .bind(account)
    .fetch_one(&owner)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO facai.mail_conversation_threads
        (workspace_id,account_id,conversation_id,thread_id,link_source)
        VALUES($1,$2,$3,$4,'manual'),($1,$2,$3,$5,'manual')",
    )
    .bind(ws)
    .bind(account)
    .bind(merged)
    .bind(local)
    .bind(other)
    .execute(&owner)
    .await
    .unwrap();
    for page in [
        store
            .list_address_mail(subject, merged, matching_email, None, 5)
            .await
            .unwrap(),
        store
            .list_contact_mail(subject, "contact", &record.id, None, None, None, 5)
            .await
            .unwrap(),
    ] {
        assert_eq!(page.total_count, 1);
        assert_eq!(page.threads[0].thread.id, merged.to_string());
        assert_eq!(page.threads[0].thread.count, Some(2));
        assert_eq!(page.threads[0].thread.subject, "combined");
    }

    // Even a caller constructing a definer invocation directly cannot supply
    // an unrelated address or reference a record owned by another subject.
    let count = |who: &str, email: &str| {
        sqlx::query_scalar::<_, i64>(
            "SELECT facai.crm_related_mail_count($1,$2,$3,$4,$5,NULL,NULL)",
        )
        .bind(ws)
        .bind(who.to_owned())
        .bind("contact")
        .bind(record_id)
        .bind(vec![email.to_owned()])
    };
    assert_eq!(
        count("other-subject@example.test", matching_email)
            .fetch_one(&app)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        count(subject, "unrelated@example.test")
            .fetch_one(&app)
            .await
            .unwrap(),
        0
    );
    assert!(matches!(
        store
            .list_contact_mail(
                "other-subject@example.test",
                "contact",
                &record.id,
                None,
                None,
                None,
                50
            )
            .await,
        Err(CrmError::NotFound)
    ));
    let first = store
        .mail_participants("Contact picker", None, 1)
        .await
        .unwrap();
    assert_eq!(first.items[0].email, "peer-shared-match@example.test");
    let second = store
        .mail_participants("Contact picker", first.next_cursor.as_deref(), 1)
        .await
        .unwrap();
    assert_eq!(second.items[0].email, "peer-shared-unrelated@example.test");
    assert!(second.next_cursor.is_none());
    assert_channel_links(&store, subject, ws, matching_email, &record.id).await;
    // Unlinking a primary email must not keep using it to match mail. The
    // social identity linked above remains available to this same record.
    let primary = Uuid::parse_str(&record.identities[0].id).unwrap();
    store
        .remove_identity(subject, &record.id, primary)
        .await
        .unwrap();
    let after = store
        .read_detail(subject, "contact", &record.id)
        .await
        .unwrap();
    assert_eq!(after.mail_count, 0);
    assert_ne!(after.record.contact.as_deref(), Some(matching_email));
    assert_eq!(after.record.identities.len(), 1);
    assert_eq!(after.record.identities[0].channel, "facebook");
}

async fn assert_channel_links(
    store: &CrmStore,
    subject: &str,
    ws: Uuid,
    owned_email: &str,
    customer: &str,
) {
    use serde_json::json;
    let peer = "peer-shared-match@example.test";
    let social = |channel: &'static str| async move {
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO facai.chat_connections
               (workspace_id,channel,provider,provider_integration_ref,provider_account_id,display_name)
             VALUES ($1,$2,'meta',$3,'crm-picker','Sample') RETURNING connection_id",
        )
        .bind(ws)
        .bind(channel)
        .bind(format!("meta-{channel}"))
        .fetch_one(store.pool())
        .await.unwrap();
        json!({"channel":channel, "externalValue":"Opaque.Peer", "integrationAccountId":id,
               "identityScope":format!("meta:{id}")})
    };
    let ig = social("instagram").await;
    let fb = social("facebook").await;
    let email = |value: &str| json!({"channel":"email", "externalValue":value});
    let mut req: CrmLinkIdentitiesRequest = serde_json::from_value(json!({
        "name":"Picker profile", "anchor":email(peer), "add":[ig,fb], "removeIds":[]
    }))
    .unwrap();
    let save = |req: &CrmLinkIdentitiesRequest| {
        store.link_identities(subject, CrmStore::validate_links(req).unwrap(), true)
    };
    let mut private = req.clone();
    private.anchor.external_value = "peer-private-match@example.test".into();
    assert!(matches!(save(&private).await, Err(CrmError::NotFound)));
    let (a, b) = tokio::join!(save(&req), save(&req));
    let profile = a.unwrap().contact_id;
    assert_eq!(profile, b.unwrap().contact_id);
    let detail = store
        .read_detail(subject, "contact", &profile)
        .await
        .unwrap();
    assert_eq!(detail.record.is_channel_profile, Some(true));
    assert_eq!(detail.record.identities.len(), 3);
    assert_eq!(detail.mail_count, 1);
    assert!(
        store
            .search_records(subject, "Picker profile")
            .await
            .unwrap()
            .items
            .is_empty()
    );
    assert!(
        !store
            .read_snapshot(subject)
            .await
            .unwrap()
            .contacts
            .iter()
            .any(|c| c.id == profile)
    );
    for identity in &req.add {
        let result = store
            .lookup_scoped_identity(
                subject,
                &identity.channel,
                &identity.external_value,
                identity.identity_scope.as_ref().unwrap(),
                identity.integration_account_id.as_ref().unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(result.exact_contact_id.as_deref(), Some(profile.as_str()));
    }
    let id_for = |channel| {
        detail
            .record
            .identities
            .iter()
            .find(|i| i.channel == channel)
            .unwrap()
            .id
            .clone()
    };
    req.contact_id = Some(profile.clone());
    req.add.clear();
    req.remove_ids = vec![id_for("facebook"), id_for("email")];
    assert!(matches!(save(&req).await, Err(CrmError::Conflict(_))));
    req.remove_ids.pop();
    req.add
        .push(serde_json::from_value(email(owned_email)).unwrap());
    assert!(matches!(save(&req).await, Err(CrmError::Conflict(_))));
    req.add.clear();
    assert!(matches!(
        store
            .link_identities(
                "other-subject@example.test",
                CrmStore::validate_links(&req).unwrap(),
                true
            )
            .await,
        Err(CrmError::NotFound)
    ));
    save(&req).await.unwrap();
    assert_eq!(
        store
            .read_detail(subject, "contact", &profile)
            .await
            .unwrap()
            .record
            .identities
            .len(),
        2
    );
    // A previously unowned peer can link to one existing customer without a new profile.
    let attach: CrmLinkIdentitiesRequest = serde_json::from_value(json!({
        "name":"No rename", "anchor":fb, "add":[email(owned_email)], "removeIds":[]
    }))
    .unwrap();
    assert_eq!(save(&attach).await.unwrap().contact_id, customer);
}
