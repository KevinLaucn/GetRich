use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_core::crypto::CredentialCrypto;
use getrich_db::account::AccountMailPreferencesStore;
use getrich_db::crm::CrmStore;
use getrich_db::frankfurter::{FrankfurterStore, frankfurter_subject};
use getrich_db::integration_settings::IntegrationSettingsStore;
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::notifications::UnifiedNotificationStore;
use getrich_db::pool::{DbRole, open_role_pool, open_url_pool};
use getrich_db::push::MailPushStore;
use getrich_integrations::frankfurter::build_no_redirect_client;
use getrich_integrations::web_push::{build_web_push_client, load_web_push_vapid};
use getrich_server::auth::{AccountSessionStore, load_dev_account_verifier};
use getrich_server::config::{AppConfig, env, listener_port};
use getrich_server::integration_settings::{IntegrationAdministration, import_legacy_environment};
use getrich_server::routes::build_router;
use getrich_server::state::{
    AppState, HandleStore, MailForegroundHub, MailRuntime, NotificationRuntime, PictureCache,
    PushRuntime,
};
use getrich_server::{notifications, public_mail};
use rand::RngCore;
use sqlx::PgPool;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::{Mutex, watch};
use tracing_subscriber::EnvFilter;
use zeroize::Zeroizing;

#[cfg(not(target_os = "linux"))]
#[global_allocator]
static ALLOCATOR: cap::Cap<std::alloc::System> = cap::Cap::new(std::alloc::System, usize::MAX);

fn merge_credential_key_env(
    canonical: Result<String, std::env::VarError>,
    legacy: Result<String, std::env::VarError>,
) -> Result<Option<Zeroizing<String>>, &'static str> {
    use std::env::VarError::NotPresent;
    match (canonical.map(Zeroizing::new), legacy.map(Zeroizing::new)) {
        (Ok(current), Ok(previous)) if current.as_str() == previous.as_str() => Ok(Some(current)),
        (Ok(current), Err(NotPresent)) | (Err(NotPresent), Ok(current)) => Ok(Some(current)),
        (Err(NotPresent), Err(NotPresent)) => Ok(None),
        _ => Err("Conflicting or invalid credential key environment configuration."),
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--routine-script") {
        #[cfg(not(target_os = "linux"))]
        if ALLOCATOR
            .set_limit(getrich_server::routine_script::MAX_PROCESS_DATA)
            .is_err()
        {
            std::process::exit(1);
        }
        std::process::exit(getrich_server::routine_script::run_stdio());
    }
    if std::env::args().nth(1).as_deref() == Some("--render-mail-thumbnail") {
        #[cfg(not(target_os = "linux"))]
        if ALLOCATOR
            .set_limit(getrich_server::mail_thumbnail::MAX_MEMORY_BYTES)
            .is_err()
        {
            std::process::exit(1);
        }
        std::process::exit(
            if getrich_server::mail_thumbnail::render_stdio().is_some() {
                0
            } else {
                1
            },
        );
    }
    serve();
}

#[tokio::main]
async fn serve() {
    if std::env::args().any(|arg| arg == "--generate-deployment-secrets") {
        let mut key = [0u8; 32];
        rand::rng().fill_bytes(&mut key);
        println!("GETRICH_MASTER_KEY={}", URL_SAFE_NO_PAD.encode(key));
        for name in [
            "POSTGRES_PASSWORD",
            "GETRICH_MAIL_DB_PASSWORD",
            "GETRICH_WEBHOOK_DB_PASSWORD",
            "GETRICH_SYNC_DB_PASSWORD",
            "GETRICH_PIXEL_DB_PASSWORD",
        ] {
            rand::rng().fill_bytes(&mut key);
            println!("{name}={}", hex::encode(key));
        }
        return;
    }
    if std::env::args().any(|arg| arg == "--healthcheck") {
        let port = listener_port(
            env("FACAI_RUNTIME").ok().as_deref() == Some("docker"),
            env("FACAI_MAIL_PROVIDER").ok().as_deref() == Some("gmail"),
        )
        .unwrap_or_else(|error| {
            eprintln!("{error}");
            std::process::exit(1);
        });
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let ok =
            std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(2)).is_ok();
        std::process::exit(if ok { 0 } else { 1 });
    }

    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .init();

    let config = match AppConfig::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };

    let importing = std::env::args().any(|arg| arg == "--import-integration-settings");

    // Resolve each direct/file pair independently. Partial split configuration
    // must fail before the application can read or modify any credential.
    let key_source = |name: &str| {
        let canonical = format!(
            "GETRICH_{}",
            name.strip_prefix("FACAI_").expect("known key name")
        );
        merge_credential_key_env(std::env::var(&canonical), std::env::var(name)).unwrap_or_else(
            |error| {
                eprintln!("{error}");
                std::process::exit(1);
            },
        )
    };
    let key_sources = [
        (
            key_source("FACAI_MASTER_KEY"),
            key_source("FACAI_MASTER_KEY_FILE"),
        ),
        (
            key_source("FACAI_STABLE_ID_KEY"),
            key_source("FACAI_STABLE_ID_KEY_FILE"),
        ),
        (
            key_source("FACAI_VISITOR_SIGNING_KEY"),
            key_source("FACAI_VISITOR_SIGNING_KEY_FILE"),
        ),
    ];
    let present = |pair: &(Option<Zeroizing<String>>, Option<Zeroizing<String>>)| {
        pair.0.is_some() || pair.1.is_some()
    };
    let crypto = if config.is_docker() || key_sources.iter().any(present) {
        let as_source = |index: usize| {
            (
                key_sources[index].0.as_ref().map(|value| value.as_str()),
                key_sources[index].1.as_ref().map(|value| value.as_str()),
            )
        };
        match CredentialCrypto::from_runtime_sources(as_source(0), as_source(1), as_source(2)) {
            Ok(c) => Some(c),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
    } else {
        None
    };

    drop(key_sources);

    let need_db = importing
        || (config.production_admin
            && (role_configured(DbRole::App)
                || config.is_mail_enabled()
                || config.frankfurter_defaults.is_some()))
        || (config.dev_mode && config.is_docker())
        || env("FACAI_TEST_DB_URL").is_ok();

    let pool = if need_db {
        if let Ok(url) = env("FACAI_TEST_DB_URL")
            && !url.trim().is_empty()
        {
            match open_url_pool(url.trim(), 5).await {
                Ok(p) => Some(p),
                Err(e) => {
                    eprintln!("Failed to open test database: {e}");
                    std::process::exit(1);
                }
            }
        } else {
            match open_role_pool(DbRole::App).await {
                Ok(p) => Some(p),
                Err(e) => {
                    eprintln!("Failed to open workspace database: {e}");
                    std::process::exit(1);
                }
            }
        }
    } else {
        None
    };

    if let Some(ref pool) = pool {
        if let Err(error) =
            getrich_db::credential_rotation::validate_runtime_keys(pool, crypto.as_ref()).await
        {
            eprintln!("{error}");
            std::process::exit(1);
        }
    } else if crypto.as_ref().is_some_and(CredentialCrypto::is_separated) {
        eprintln!("Separated credential keys require a migrated database and recorded cutover.");
        std::process::exit(1);
    }

    let integration_store = pool
        .clone()
        .zip(crypto.clone())
        .map(|(pool, crypto)| IntegrationSettingsStore::new(pool, crypto));
    // Explicit private one-time migration; the CLI never starts listeners.
    if importing {
        let outcome = async {
            let store = integration_store.as_ref().ok_or(
                "Integration import requires the application database role and master key.",
            )?;
            let mut count = import_legacy_environment(store).await?;
            if let Some(ref settings) = config.frankfurter_defaults {
                let email = config
                    .admin_email
                    .as_deref()
                    .ok_or("Frankfurter import requires the configured administrator.")?;
                let subject = frankfurter_subject(config.production_admin, email);
                let pool = pool
                    .clone()
                    .ok_or("Frankfurter import requires the application database role.")?;
                if FrankfurterStore::new(pool)
                    .upsert_if_unchanged(&subject, settings, None)
                    .await
                    .map_err(|_| "Could not import Frankfurter settings.")?
                    .is_some()
                {
                    count += 1;
                }
            }
            Ok::<_, &'static str>(count)
        }
        .await;
        match outcome {
            Ok(count) => println!("Integration configuration imported: {count} provider(s)."),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        return;
    }
    // Existing environment-managed deployments are backwards-compatible.
    // This insert-only path is skipped by the new production template.
    if config.is_mail_enabled()
        && let Some(store) = integration_store.as_ref()
        && let Err(error) = import_legacy_environment(store).await
    {
        eprintln!("{error}");
        std::process::exit(1);
    }

    let managed = integration_store.is_some() && config.is_docker();
    let pixel_host = config
        .mail_pixel_origin
        .as_deref()
        .filter(|_| managed)
        .map(|origin| public_mail::pixel::dedicated_host(origin, &config.allowed_hosts))
        .transpose()
        .unwrap_or_else(|error| {
            eprintln!("{error}");
            std::process::exit(1);
        });
    let pixel_pool = optional_role_pool(DbRole::MailPixel, pixel_host.is_some()).await;
    let webhook_pool = optional_role_pool(DbRole::WebhookIngress, managed).await;
    let worker_pool = optional_role_pool(DbRole::MailSyncWorker, managed).await;
    let mut integrations = if let Some(store) = integration_store {
        Some(
            IntegrationAdministration::new(
                store,
                pixel_pool.is_some(),
                webhook_pool.is_some(),
                worker_pool.is_some(),
            )
            .await
            .unwrap_or_else(|_| {
                eprintln!("Could not load saved integration configuration.");
                std::process::exit(1);
            }),
        )
    } else {
        None
    };

    if let Some(admin) = integrations.as_mut() {
        admin.chat_media = getrich_server::r2_storage::SharedR2Config::from_env()
            .map(getrich_server::chat::media::MediaStore::new);
    }
    let sessions = if config.production_admin {
        Some(Arc::new(
            AccountSessionStore::new(
                config.admin_verifier.clone(),
                config.admin_email.clone(),
                true,
                config.session_cookie_port(),
            )
            .with_account_database(pool.clone(), &config.public_origin),
        ))
    } else if config.dev_mode && config.is_docker() {
        let verifier = load_dev_account_verifier().await;
        Some(Arc::new(
            AccountSessionStore::new(
                verifier,
                config.admin_email.clone(),
                false,
                config.session_cookie_port(),
            )
            .with_account_database(pool.clone(), &config.public_origin),
        ))
    } else {
        None
    };

    let prefs_store = pool.clone().map(AccountMailPreferencesStore::new);
    let crm_store = pool.clone().map(CrmStore::new);
    let frankfurter_store = pool.clone().map(FrankfurterStore::new);

    let foreground_hub = Arc::new(MailForegroundHub::new());
    let notifications = pool.clone().map(|p| {
        Arc::new(NotificationRuntime {
            store: UnifiedNotificationStore::new(p),
            foreground: Arc::clone(&foreground_hub),
        })
    });

    let push = if config.web_push_enabled
        && let Some(ref p) = pool
    {
        match load_web_push_vapid(&config.web_push_vapid_file).await {
            Ok(vapid) => match build_web_push_client() {
                Ok(http_client) => Some(Arc::new(PushRuntime {
                    store: MailPushStore::new(p.clone()),
                    vapid,
                    foreground: Arc::clone(&foreground_hub),
                    http_client,
                })),
                Err(error) => {
                    eprintln!(
                        "Web Push is disabled: failed to initialize HTTPS client: {}",
                        error.without_url()
                    );
                    None
                }
            },
            Err(_) => {
                eprintln!("Web Push is disabled: check private VAPID configuration.");
                None
            }
        }
    } else {
        None
    };

    let mail = if managed || config.is_mail_enabled() {
        let mut handle_secret = [0u8; 32];
        rand::rng().fill_bytes(&mut handle_secret);

        let archive = pool.clone().map(MailArchiveStore::new);

        Some(Arc::new(MailRuntime {
            archive,
            handles: HandleStore::default(),
            handle_secret,
            picture_cache: PictureCache::default(),
        }))
    } else {
        None
    };

    let tasks = pool.clone().map(getrich_db::tasks::TaskStore::new);
    let codex_initial_enabled = if let Some(ref admin) = integrations {
        admin
            .store
            .read::<getrich_server::codex_provider::SavedCodexSettings>(
                getrich_db::integration_settings::Provider::OpenAiCodex,
            )
            .await
            .ok()
            .flatten()
            .map(|(_, cfg)| cfg.enabled)
            .unwrap_or(true)
    } else {
        true
    };
    let (codex, codex_enabled, agent_runtime) =
        getrich_server::state::build_agent_subsystems(&config.app_data_dir, codex_initial_enabled);
    let agent_store = pool.clone().map(getrich_db::agent::AgentStore::new);
    if let Some(ref store) = agent_store {
        let _ = store.mark_interrupted_runs_on_startup().await;
    }

    let redis_cfg = getrich_infra::RedisConfig::from_env().unwrap_or_else(|error| {
        eprintln!("{error}");
        std::process::exit(1);
    });
    let infra = Arc::new(getrich_infra::InfraRuntime::from_config(redis_cfg).await);

    let gmail_client = getrich_integrations::gmail::GmailClient::new();
    let gmail_store = match (&pool, &crypto) {
        (Some(p), Some(c)) => Some(getrich_db::gmail::PostgresGmailStore::new(
            p.clone(),
            c.clone(),
        )),
        _ => None,
    };
    let gmail_token_manager = getrich_server::gmail_auth::GmailTokenManager::with_configuration(
        integrations.as_ref().map(|a| a.gmail.subscribe()),
    );

    if let (Some(r2_cfg), Some(db_pool)) = (
        getrich_server::mail_r2_cache::MailR2Config::from_env(),
        pool.as_ref(),
    ) {
        let r2_cache = Arc::new(getrich_server::mail_r2_cache::R2MailAssetCache::new(
            r2_cfg,
            db_pool.clone(),
        ));
        if getrich_server::mail_asset_reader::set_mail_asset_cache(r2_cache.clone()).is_ok() {
            getrich_server::mail_r2_cache::spawn_r2_cleanup_worker(r2_cache);
        }
    }

    let webdav = Arc::new(getrich_server::webdav_dav::WebDavRuntime::from_env(
        pool.clone(),
    ));

    let state = Arc::new(AppState {
        integrations,
        config: config.clone(),
        crypto,
        sessions,
        prefs_store,
        mail_translation: pool
            .clone()
            .map(getrich_db::mail_translation::MailTranslationStore::new),
        crm_store,
        frankfurter_store,
        frankfurter_mem: Mutex::new(HashMap::new()),
        http_client: build_no_redirect_client(),
        gmail_client: gmail_client.clone(),
        gmail_store: gmail_store.clone(),
        gmail_token_manager: gmail_token_manager.clone(),
        mail,
        push,
        notifications,
        tasks,
        codex,
        codex_enabled,
        agent_runtime,
        agent_store,
        infra,
        webdav,
    });

    let foreground = Some(foreground_hub);
    let (stop, stop_rx) = watch::channel(false);

    let mut app = build_router(Arc::clone(&state));
    let (worker, send_worker, gmail_worker) = if let Some(admin) = &state.integrations {
        if let Some(pool) = webhook_pool
            && let Some(c) = state.crypto.as_ref()
        {
            app = app.merge(public_mail::gmail_pubsub::router(Arc::new(
                public_mail::gmail_pubsub::GmailPubSubState {
                    allowed_hosts: Some(config.allowed_hosts.clone()),
                    settings: admin.gmail.subscribe(),
                    override_origin: admin.gmail_origin_override.clone(),
                    client: gmail_client.clone(),
                    store: getrich_db::gmail::PostgresGmailStore::new(pool, c.clone()),
                },
            )));
        }
        if let (Some(host), Some(pool)) = (pixel_host, pixel_pool) {
            app = app.merge(public_mail::pixel::router_for_host(host, pool));
        }
        let gmail_sync_worker = match (worker_pool.as_ref(), state.crypto.as_ref()) {
            (Some(pool), Some(c)) => {
                let engine = Arc::new(
                    getrich_server::gmail_sync::GmailSyncEngine::new(
                        getrich_db::gmail::PostgresGmailStore::new(pool.clone(), c.clone()),
                        gmail_client.clone(),
                        gmail_token_manager.clone(),
                    )
                    .with_infra(state.infra.clone())
                    .with_notification_config(&config)
                    .with_watch_lifecycle(admin.gmail_write.clone(), admin.gmail.subscribe()),
                );
                Some(tokio::spawn(
                    getrich_server::gmail_sync::supervise_gmail_sync(
                        engine,
                        admin.gmail.subscribe(),
                        admin.gmail_origin_override.clone(),
                        stop_rx.clone(),
                    ),
                ))
            }
            _ => None,
        };
        let gmail_send_worker = match (worker_pool.as_ref(), state.crypto.as_ref()) {
            (Some(pool), Some(c)) => {
                let processor = Arc::new(
                    getrich_server::gmail_send::GmailSendProcessor::new(
                        pool.clone(),
                        getrich_db::gmail::PostgresGmailStore::new(pool.clone(), c.clone()),
                        gmail_client.clone(),
                        gmail_token_manager.clone(),
                    )
                    .with_sender_authority(c, config.admin_email.as_deref())
                    .with_infra(state.infra.clone())
                    .with_archive_lifecycle(admin.gmail_write.clone()),
                );
                Some(tokio::spawn(
                    getrich_server::gmail_send::supervise_gmail_send(
                        processor,
                        admin.gmail.subscribe(),
                        admin.gmail_origin_override.clone(),
                        stop_rx.clone(),
                    ),
                ))
            }
            _ => None,
        };
        (
            None::<tokio::task::JoinHandle<()>>,
            gmail_send_worker,
            gmail_sync_worker,
        )
    } else {
        (None, None, None)
    };
    if let Some(pool) = worker_pool.as_ref() {
        getrich_server::gmail_mail_ops::start_mutation_workers(
            &state,
            pool.clone(),
            stop_rx.clone(),
        );
    }
    // Staging originals outlive the optional R2 cache and even a disconnected
    // mailbox. The mail-sync role owns this bounded, independent maintenance.
    if let Some(pool) = worker_pool.as_ref() {
        let pool = pool.clone();
        let mut stopping = stop_rx.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(300));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                if *stopping.borrow() {
                    break;
                }
                let due = tokio::select! {
                    changed = stopping.changed() => {
                        if changed.is_err() { break; }
                        false
                    },
                    _ = ticker.tick() => true,
                };
                if due
                    && let Err(error) =
                        sqlx::query_scalar::<_, i32>("SELECT facai.prune_mail_staging_garbage(100)")
                            .fetch_one(&pool)
                            .await
                {
                    tracing::warn!(%error, "Mail staging garbage cleanup failed");
                }
            }
        });
    }
    let _infra_jobs = getrich_server::infra_jobs::start(&state, stop_rx.clone());
    getrich_server::chat::media::start_cleanup(&state, stop_rx.clone());
    let _wechat = getrich_server::wechat_bot::start(&state, stop_rx.clone());
    let _notification_worker = notifications::start(&state, stop_rx.clone());
    let _task_reminder_worker = getrich_server::task_reminders::start(&state, stop_rx.clone());
    let _routine_worker = getrich_server::routines::start(&state, stop_rx.clone());
    let _instagram_token_worker =
        getrich_server::chat::meta_lifecycle::start_meta_lifecycle(&state, stop_rx.clone());
    let translation_worker = getrich_server::mail_translation::start(&state, stop_rx.clone());
    getrich_server::chat::zernio_lifecycle::initialize_zernio_projection(&state, stop_rx.clone())
        .await;
    let bind_ip = if config.is_docker() {
        [0, 0, 0, 0]
    } else {
        [127, 0, 0, 1]
    };
    let addr = SocketAddr::from((bind_ip, config.port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind listener");
    println!("搞钱办：http://{addr}/");

    let notify_stop = stop.clone();
    let server = axum::serve(listener, app).with_graceful_shutdown(async move {
        shutdown_signal().await;
        let _ = notify_stop.send(true);
        if let Some(hub) = foreground {
            hub.close().await;
        }
    });
    let result = server.await;
    let _ = stop.send(true);
    if let Some(worker) = worker {
        let _ = worker.await;
    }
    if let Some(send_worker) = send_worker {
        let _ = send_worker.await;
    }
    if let Some(gmail_worker) = gmail_worker {
        let _ = gmail_worker.await;
    }
    if let Some(translation_worker) = translation_worker {
        let _ = translation_worker.await;
    }
    state.codex.shutdown_all().await;
    result.expect("serve app");
}

fn role_configured(role: DbRole) -> bool {
    [role.password_env(), role.password_file_env()]
        .iter()
        .any(|name| std::env::var(name).is_ok_and(|value| !value.trim().is_empty()))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

async fn optional_role_pool(role: DbRole, needed: bool) -> Option<PgPool> {
    if !needed || !role_configured(role) {
        return None;
    }
    Some(open_role_pool(role).await.unwrap_or_else(|_| {
        eprintln!(
            "Could not open the isolated database role {}.",
            role.username()
        );
        std::process::exit(1);
    }))
}

#[cfg(test)]
mod credential_env_tests {
    use super::merge_credential_key_env;
    use std::env::VarError::NotPresent;

    #[test]
    fn key_alias_conflict_is_rejected_without_exposing_values() {
        assert!(
            merge_credential_key_env(Ok("secret-first".into()), Ok("secret-second".into()))
                .is_err()
        );
        assert_eq!(
            merge_credential_key_env(Err(NotPresent), Ok("old-fixture".into()))
                .unwrap()
                .unwrap()
                .as_str(),
            "old-fixture"
        );
        assert_eq!(
            merge_credential_key_env(Ok("same".into()), Ok("same".into()))
                .unwrap()
                .unwrap()
                .as_str(),
            "same"
        );
        assert!(
            merge_credential_key_env(Err(NotPresent), Err(NotPresent))
                .unwrap()
                .is_none()
        );
    }
}
