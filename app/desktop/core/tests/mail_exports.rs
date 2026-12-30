use getrich_desktop_core::{DesktopPaths, LocalDatabase, mail_exports::MailExport};
use std::{fs, path::Path};

const SCOPE: &str = "server-user";

#[test]
fn shared_budget_reclaims_old_cache_then_protects_saved_and_edited_files() {
    use getrich_desktop_core::attachment_quota::{LIMIT_MESSAGE, enforce_limit};
    let tmp = tempfile::tempdir().unwrap();
    let (paths, mut db, mut item) = fixture(tmp.path());
    paths.ensure_account_initialized("second").unwrap();
    let mut other = LocalDatabase::open(&paths.account_db_path("second")).unwrap();
    let now = chrono::Utc::now().timestamp();
    let write_thumb = |db: &mut LocalDatabase, limit| {
        db.put_attachment_cache_entry(
            &paths,
            "second",
            "mail",
            "a",
            "v",
            "thumb",
            "att",
            "other",
            1,
            "image/webp",
            b"1234",
            limit,
            now - 3,
        )
        .unwrap()
    };
    assert!(write_thumb(&mut other, 10));
    cache(&paths, &mut db, &item, "original", b"first");
    assert!(item.save(&paths, &mut db, SCOPE, 10).unwrap());
    let stats = paths.storage_stats(Some(SCOPE)).unwrap();
    assert_eq!(
        (stats.saved_attachments_bytes, stats.attachments_bytes),
        (5, 5)
    );
    assert!(
        other
            .get_attachment_cache_entry(&paths, "second", "mail", "a", "v", "thumb", 1, now)
            .unwrap()
            .is_none()
    );
    let dir = item.open_folder(&paths, &db, SCOPE).unwrap();
    let saved = dir.join("design.pdf");
    enforce_limit(&paths, 5).unwrap();
    assert_eq!(paths.storage_stats(None).unwrap().attachments_bytes, 0);
    assert!(item.save(&paths, &mut db, SCOPE, 5).unwrap());
    fs::write(&saved, b"user-edited").unwrap();
    enforce_limit(&paths, 4).unwrap();
    assert!(!write_thumb(&mut other, 10));
    cache(&paths, &mut db, &item, "original", b"first");
    assert_eq!(
        item.save(&paths, &mut db, SCOPE, 15).unwrap_err(),
        LIMIT_MESSAGE
    );
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    assert_eq!(fs::read(&saved).unwrap(), b"user-edited");
    item.thread = "another-thread".into();
    cache(&paths, &mut db, &item, "original", b"first");
    // Within 16 bytes we can retain one 11-byte edit and one 5-byte export, not a cache copy too.
    assert!(item.save(&paths, &mut db, SCOPE, 16).unwrap());
    assert_ne!(dir, item.open_folder(&paths, &db, SCOPE).unwrap());
    let stats = paths.storage_stats(None).unwrap();
    assert_eq!(
        (stats.saved_attachments_bytes, stats.attachments_bytes),
        (16, 0)
    );
    assert!(!write_thumb(&mut other, 0));
    assert!(write_thumb(&mut other, 20));
    other
        .clear_managed_attachment_cache(&paths, "second")
        .unwrap();
    assert_eq!(
        paths.storage_stats(None).unwrap().saved_attachments_bytes,
        16
    );
}

#[test]
fn interrupted_index_recovers_the_existing_folder_without_another_copy() {
    let tmp = tempfile::tempdir().unwrap();
    let (paths, mut db, mut item) = fixture(tmp.path());
    item.date.clear();
    cache(&paths, &mut db, &item, "original", b"first");
    db.conn()
        .execute_batch(
            "CREATE TRIGGER fail_index BEFORE INSERT ON saved_mail_attachments
        BEGIN SELECT RAISE(FAIL, 'interruption'); END;",
        )
        .unwrap();
    assert!(item.save(&paths, &mut db, SCOPE, 10).is_err());
    db.conn().execute_batch("DROP TRIGGER fail_index;").unwrap();
    item.subject = "Re: new title".into();
    item.date = "2027-01-12".into();
    assert!(item.save(&paths, &mut db, SCOPE, 10).unwrap());
    let dir = item.open_folder(&paths, &db, SCOPE).unwrap();
    assert!(
        dir.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("日期未知_Business Card Design_")
    );
    assert_eq!(fs::read_dir(dir.parent().unwrap()).unwrap().count(), 1);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    assert_eq!(fs::read(dir.join("design.pdf")).unwrap(), b"first");
}

#[test]
fn simultaneous_writers_reserve_one_shared_budget_including_abandoned_files() {
    let tmp = tempfile::tempdir().unwrap();
    let (paths, db, _) = fixture(tmp.path());
    paths.ensure_account_initialized("other").unwrap();
    let second = LocalDatabase::open(&paths.account_db_path("other")).unwrap();
    let temp = paths.temp_attachments_dir(SCOPE);
    fs::create_dir_all(&temp).unwrap();
    fs::write(temp.join("export.part.orphan"), b"123").unwrap();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|threads| {
        for (scope, mut conn) in [(SCOPE, db), ("other", second)] {
            let gate = &barrier;
            let roots = &paths;
            threads.spawn(move || {
                gate.wait();
                assert!(
                    conn.put_attachment_cache_entry(
                        roots,
                        scope,
                        "mail",
                        "a",
                        "rev",
                        "original",
                        "att",
                        "msg",
                        1,
                        "text/plain",
                        b"data",
                        7,
                        1
                    )
                    .unwrap()
                );
            });
        }
    });
    assert_eq!(paths.storage_stats(None).unwrap().attachments_bytes, 7);
    let mut db = LocalDatabase::open(&paths.account_db_path(SCOPE)).unwrap();
    db.run_attachment_cache_eviction(&paths, SCOPE, 7, chrono::Utc::now().timestamp() + 86401)
        .unwrap();
    assert!(!temp.join("export.part.orphan").exists());
}

#[test]
fn failed_cache_index_does_not_publish_an_orphan_and_zero_is_never_unlimited() {
    use getrich_desktop_core::{DesktopSettings, DesktopSettingsStore};
    let tmp = tempfile::tempdir().unwrap();
    let (paths, mut db, _) = fixture(tmp.path());
    let store = DesktopSettingsStore::new(&paths);
    let settings = DesktopSettings {
        attachment_cache_limit_mb: 0,
        ..Default::default()
    };
    assert!(store.save_settings(&settings).is_err());
    fs::create_dir_all(paths.config_dir()).unwrap();
    fs::write(
        paths.config_dir().join("desktop-settings.json"),
        serde_json::to_vec(&settings).unwrap(),
    )
    .unwrap();
    assert_eq!(store.load_settings().attachment_cache_limit_mb, 1024);
    db.conn()
        .execute_batch(
            "CREATE TRIGGER failed BEFORE INSERT ON attachment_cache_entries
        BEGIN SELECT RAISE(FAIL, 'interruption'); END;",
        )
        .unwrap();
    assert!(
        db.put_attachment_cache_entry(
            &paths,
            SCOPE,
            "mail",
            "asset",
            "v",
            "original",
            "att",
            "msg",
            1,
            "text/plain",
            b"test",
            8,
            1
        )
        .is_err()
    );
    assert_eq!(paths.storage_stats(None).unwrap().attachments_bytes, 0);
}

#[test]
fn external_saved_files_block_new_writes_across_accounts() {
    let tmp = tempfile::tempdir().unwrap();
    let (paths, mut db, _) = fixture(tmp.path());
    let dir = paths.data_root().join("Mail Attachments").join("old");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("edited.pdf"), b"edited").unwrap();
    let write = db
        .put_attachment_cache_entry(
            &paths,
            SCOPE,
            "mail",
            "asset",
            "rev",
            "original",
            "att",
            "msg",
            1,
            "application/pdf",
            b"123",
            8,
            1,
        )
        .unwrap();
    assert!(!write);
    assert_eq!(fs::read(dir.join("edited.pdf")).unwrap(), b"edited");
}

fn fixture(base: &Path) -> (DesktopPaths, LocalDatabase, MailExport) {
    let paths = DesktopPaths::from_roots(base.join("program"), base.join("自选 数据盘"));
    paths.ensure_account_initialized(SCOPE).unwrap();
    let mut db = LocalDatabase::open(&paths.account_db_path(SCOPE)).unwrap();
    db.observe_mailbox_auth_generation(SCOPE, "mailbox", 1)
        .unwrap();
    (paths, db, sample())
}

fn sample() -> MailExport {
    MailExport {
        mailbox: "mailbox".into(),
        thread: "conversation".into(),
        message_id: "first".into(),
        asset_id: "asset".into(),
        auth_generation: 1,
        source_revision: "rev".into(),
        subject: "Business Card Design".into(),
        date: "2026-12-30".into(),
        filename: "design.pdf".into(),
    }
}

fn cache(
    paths: &DesktopPaths,
    db: &mut LocalDatabase,
    spec: &MailExport,
    variant: &str,
    bytes: &[u8],
) {
    assert!(
        db.put_attachment_cache_entry(
            paths,
            SCOPE,
            &spec.mailbox,
            &spec.asset_id,
            &spec.source_revision,
            variant,
            "att",
            &spec.message_id,
            1,
            "application/octet-stream",
            bytes,
            1024 * 1024,
            chrono::Utc::now().timestamp()
        )
        .unwrap()
    );
}

#[test]
fn saves_originals_once_and_preserves_edited_files_across_cleanup_and_root_move() {
    let tmp = tempfile::tempdir().unwrap();
    let (paths, mut db, mut item) = fixture(tmp.path());
    cache(&paths, &mut db, &item, "thumb", b"webp");
    assert!(!item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    assert!(!paths.data_root().join("Mail Attachments").exists());
    cache(&paths, &mut db, &item, "original", b"%PDF-first");
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    let dir = item.open_folder(&paths, &db, SCOPE).unwrap();
    assert_eq!(
        dir.parent().unwrap(),
        paths.data_root().join("Mail Attachments")
    );
    assert!(
        dir.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("2026-12-30_Business Card Design_")
    );
    assert_eq!(fs::read(dir.join("design.pdf")).unwrap(), b"%PDF-first");
    #[cfg(windows)]
    {
        // Verify the final file, not just the staging file. FAT/exFAT lack named streams.
        let probe = tmp.path().join("probe");
        fs::write(&probe, b"").unwrap();
        match fs::write(tmp.path().join("probe:check"), b"1") {
            Ok(()) => assert_eq!(
                fs::read(dir.join("design.pdf:Zone.Identifier")).unwrap(),
                b"[ZoneTransfer]\r\nZoneId=3\r\n"
            ),
            Err(e) if matches!(e.raw_os_error(), Some(50 | 123)) => (),
            Err(e) => panic!("cannot probe named streams: {e}"),
        }
    }
    item.subject = "Re: updated".into();
    item.date = "2027-02-01".into();
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::write(dir.join("design.pdf"), b"user edits").unwrap();
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    assert_eq!(fs::read(dir.join("design.pdf")).unwrap(), b"user edits");
    assert_eq!(fs::read(dir.join("design (2).pdf")).unwrap(), b"%PDF-first");
    item.message_id = "reply".into();
    assert!(!item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    item.asset_id = "other".into();
    cache(&paths, &mut db, &item, "original", b"%PDF-other");
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    assert_eq!(item.open_folder(&paths, &db, SCOPE).unwrap(), dir);
    assert_eq!(fs::read(dir.join("design (3).pdf")).unwrap(), b"%PDF-other");
    // Simulate interruption between no-clobber publication and recording the filename.
    db.conn()
        .execute(
            "DELETE FROM saved_mail_attachments WHERE filename='design (3).pdf'",
            [],
        )
        .unwrap();
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);
    db.clear_managed_attachment_cache(&paths, SCOPE).unwrap();
    db.clear_rebuildable_cache().unwrap();
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    assert!(!paths.install_root().join("Mail Attachments").exists());
    drop(db);
    let moved = DesktopPaths::from_roots(paths.install_root(), tmp.path().join("moved"));
    fs::rename(paths.data_root(), moved.data_root()).unwrap();
    let mut db = LocalDatabase::open(&moved.account_db_path(SCOPE)).unwrap();
    assert!(item.save(&moved, &mut db, SCOPE, 1024).unwrap());
    let moved_dir = item.open_folder(&moved, &db, SCOPE).unwrap();
    assert_eq!(moved_dir.file_name(), dir.file_name());
    assert!(moved_dir.starts_with(moved.data_root()));
    fs::remove_file(moved_dir.join("design (3).pdf")).unwrap();
    assert!(!item.save(&moved, &mut db, SCOPE, 1024).unwrap());
}

#[test]
fn validates_scope_mailbox_generation_names_and_links() {
    let tmp = tempfile::tempdir().unwrap();
    let (paths, mut db, mut item) = fixture(tmp.path());
    item.subject = "../a\\b:??".into();
    item.filename = "CON.pdf".into();
    cache(&paths, &mut db, &item, "original", b"data");
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    let dir = item.open_folder(&paths, &db, SCOPE).unwrap();
    assert!(dir.join("_CON.pdf").is_file());
    assert!(item.open_folder(&paths, &db, "another").is_err());
    assert!(!item.save(&paths, &mut db, "another", 1024).unwrap());
    item.mailbox = "different".into();
    db.observe_mailbox_auth_generation(SCOPE, "different", 1)
        .unwrap();
    cache(&paths, &mut db, &item, "original", b"data");
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    assert_ne!(item.open_folder(&paths, &db, SCOPE).unwrap(), dir);
    item.asset_id = "second".into();
    item.filename = format!("../../C:\\{}:stream.ai ", "图".repeat(300));
    cache(&paths, &mut db, &item, "original", b"other");
    assert!(item.save(&paths, &mut db, SCOPE, 1024).unwrap());
    assert!(
        fs::read_dir(item.open_folder(&paths, &db, SCOPE).unwrap())
            .unwrap()
            .flatten()
            .any(|entry| entry.path().extension().is_some_and(|s| s == "ai"))
    );
    item.filename = "desktop.ini".into();
    assert!(item.save(&paths, &mut db, SCOPE, 1024).is_err());
    item.filename = "proof.eps".into();
    db.observe_mailbox_auth_generation(SCOPE, "different", 2)
        .unwrap();
    assert!(item.save(&paths, &mut db, SCOPE, 1024).is_err());
    assert!(item.open_folder(&paths, &db, SCOPE).is_err());
    #[cfg(unix)]
    {
        item.mailbox = "mailbox".into();
        item.asset_id = "asset".into();
        let outside = tmp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        fs::rename(&dir, tmp.path().join("old")).unwrap();
        std::os::unix::fs::symlink(&outside, &dir).unwrap();
        assert!(item.save(&paths, &mut db, SCOPE, 1024).is_err());
        assert!(item.open_folder(&paths, &db, SCOPE).is_err());
        assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
    }
}

#[test]
fn concurrent_exports_keep_distinct_bytes_and_tombstones_stop_reuse() {
    let tmp = tempfile::tempdir().unwrap();
    let (paths, mut db, first) = fixture(tmp.path());
    let second = MailExport {
        asset_id: "another".into(),
        ..sample()
    };
    cache(&paths, &mut db, &first, "original", b"one");
    cache(&paths, &mut db, &second, "original", b"two");
    let barrier = std::sync::Barrier::new(3);
    let connections = [&first, &second, &first].map(|spec| {
        (
            spec,
            LocalDatabase::open(&paths.account_db_path(SCOPE)).unwrap(),
        )
    });
    std::thread::scope(|threads| {
        for (spec, mut conn) in connections {
            let gate = &barrier;
            let roots = &paths;
            threads.spawn(move || {
                gate.wait();
                assert!(spec.save(roots, &mut conn, SCOPE, 1024).unwrap());
            });
        }
    });
    let dir = first.open_folder(&paths, &db, SCOPE).unwrap();
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
    let mut bytes = ["design.pdf", "design (2).pdf"].map(|name| fs::read(dir.join(name)).unwrap());
    bytes.sort();
    assert_eq!(bytes, [b"one", b"two"]);
    db.conn()
        .execute(
            "INSERT INTO kv_cache (cache_key,namespace,payload_json,updated_at)
        VALUES ('attachment_cache:deleted_message:mailbox:first','attachment-cache-meta','1',1)",
            [],
        )
        .unwrap();
    assert!(first.save(&paths, &mut db, SCOPE, 1024).is_err());
    assert!(first.open_folder(&paths, &db, SCOPE).is_err());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
}
