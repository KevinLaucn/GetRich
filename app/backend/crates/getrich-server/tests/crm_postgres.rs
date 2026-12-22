use getrich_core::contracts::{
    CrmBulkPatchRequest, CrmClassificationCreateRequest, CrmFileUploadRequest, CrmIdentityInput,
    CrmImportClassificationItem, CrmImportRecordItem, CrmImportSnapshotRequest,
    CrmRecordCreateRequest, CrmRecordPatchRequest, CrmTaskCreateRequest, CrmTaskPatchRequest,
};
use getrich_db::crm::{CrmError, CrmStore};
use getrich_db::pool::open_url_pool;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL fixture via app/backend/tests/run-rust-postgres.sh"]
async fn crm_postgres_migration_permissions_identities_tasks_files_and_import() {
    let db_url = std::env::var("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL")
        .expect("GETRICH_PROVIDER_SETTINGS_TEST_DB_URL must be set");
    let pool = open_url_pool(&db_url, 5).await.expect("open fixture pool");
    let store = CrmStore::new(pool);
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
    store
        .delete_task(subject, task_uuid)
        .await
        .expect("delete task");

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
}
