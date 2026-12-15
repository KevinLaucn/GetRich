use getrich_core::crypto::CredentialCrypto;
use getrich_db::account::AccountMailPreferencesStore;
use getrich_db::frankfurter::FrankfurterStore;
use getrich_db::mail_archive::MailArchiveStore;
use getrich_db::nylas_bindings::PostgresNylasStore;
use getrich_db::pool::{DbRole, open_role_pool, open_url_pool};
use getrich_db::push::MailPushStore;
use getrich_integrations::frankfurter::build_no_redirect_client;
use getrich_integrations::nylas::{NylasClient, NylasSettings};
use getrich_integrations::web_push::load_web_push_vapid;
use getrich_server::auth::{AccountSessionStore, load_dev_account_verifier};
use getrich_server::config::{AppConfig, listener_port};
use getrich_server::routes::build_router;
use getrich_server::state::{AppState, MailForegroundHub, NylasRuntime, PushRuntime};
use rand::RngCore;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    if std::env::args().any(|arg| arg == "--healthcheck") {
        let port = listener_port(
            std::env::var("FACAI_RUNTIME").ok().as_deref() == Some("docker"),
            std::env::var("FACAI_MAIL_PROVIDER").ok().as_deref() == Some("nylas"),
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

    let crypto = if config.is_docker()
        || std::env::var("FACAI_MASTER_KEY_FILE").is_ok()
        || std::env::var("FACAI_MASTER_KEY").is_ok()
    {
        match CredentialCrypto::from_env_or_file(
            std::env::var("FACAI_MASTER_KEY").ok().as_deref(),
            std::env::var("FACAI_MASTER_KEY_FILE").ok().as_deref(),
        ) {
            Ok(c) => Some(c),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
    } else {
        None
    };

    let need_db = (config.production_admin
        && (config.is_nylas_enabled() || config.frankfurter_defaults.is_some()))
        || (config.dev_mode && config.is_docker())
        || std::env::var("FACAI_TEST_DB_URL").is_ok();

    let pool = if need_db {
        if let Ok(url) = std::env::var("FACAI_TEST_DB_URL")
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

    let sessions = if config.production_admin {
        Some(Arc::new(AccountSessionStore::new(
            config.admin_verifier.clone(),
            config.admin_email.clone(),
            true,
            config.session_cookie_port(),
        )))
    } else if config.dev_mode && config.is_docker() {
        let verifier = load_dev_account_verifier().await;
        Some(Arc::new(AccountSessionStore::new(
            verifier,
            config.admin_email.clone(),
            false,
            config.session_cookie_port(),
        )))
    } else {
        None
    };

    let prefs_store = pool.clone().map(AccountMailPreferencesStore::new);
    let frankfurter_store = if !config.production_admin || config.frankfurter_defaults.is_some() {
        pool.clone().map(FrankfurterStore::new)
    } else {
        None
    };

    let push = if config.web_push_enabled
        && config.is_nylas_enabled()
        && config.local_mail_sync
        && let Some(ref p) = pool
    {
        match load_web_push_vapid(&config.web_push_vapid_file).await {
            Ok(vapid) => Some(Arc::new(PushRuntime {
                store: MailPushStore::new(p.clone()),
                vapid,
                foreground: Arc::new(MailForegroundHub::new()),
            })),
            Err(_) => {
                eprintln!("Web Push is disabled: check private VAPID configuration.");
                None
            }
        }
    } else {
        None
    };

    let nylas = if config.is_nylas_enabled() {
        let mut handle_secret = [0u8; 32];
        rand::rng().fill_bytes(&mut handle_secret);

        let (pg_store, managed_settings, archive) = if config.is_docker() {
            let settings = match NylasSettings::from_env() {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1);
                }
            };
            let p = pool.clone().expect("docker nylas requires database");
            let pg = PostgresNylasStore::new(
                p.clone(),
                &settings.application_id,
                settings.region_str(),
                &settings.api_key,
                true,
            );
            let arch = MailArchiveStore::new(p);
            (Some(pg), Some(settings), Some(arch))
        } else {
            (None, None, None)
        };

        Some(Arc::new(NylasRuntime {
            client: NylasClient::new(),
            managed: config.is_docker(),
            write_enabled: config.write_enabled,
            tracking_available: config.mail_pixel_origin.is_some(),
            webhook_destination_id: config.webhook_destination_id.clone(),
            pg_store,
            managed_settings,
            archive,
            local_json_path: config.app_data_dir.join("nylas-config.json"),
            draft: Mutex::new(None),
            authorization: Mutex::new(None),
            op_lock: Mutex::new(()),
            handles: RwLock::new(HashMap::new()),
            handle_secret,
            picture_cache: Mutex::new(HashMap::new()),
        }))
    } else {
        None
    };

    let state = Arc::new(AppState {
        zernio_enabled: config.dev_mode && config.is_docker(),
        config: config.clone(),
        crypto,
        sessions,
        prefs_store,
        frankfurter_store,
        frankfurter_mem: Mutex::new(HashMap::new()),
        http_client: build_no_redirect_client(),
        nylas,
        push,
    });

    let dispatcher = getrich_server::mail_notifications::start(&state);
    let app = build_router(state);
    let bind_ip = if config.is_docker() {
        [0, 0, 0, 0]
    } else {
        [127, 0, 0, 1]
    };
    let addr = SocketAddr::from((bind_ip, config.port));
    println!("搞钱办：http://{addr}/");
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind listener");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("serve app");
    if let Some(dispatcher) = dispatcher {
        dispatcher.abort();
    }
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
