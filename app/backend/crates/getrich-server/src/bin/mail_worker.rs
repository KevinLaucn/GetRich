use getrich_db::pool::{DbRole, open_role_pool};
use getrich_integrations::nylas::NylasSettings;
use getrich_server::mail_worker;
use tokio::sync::watch;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let settings = NylasSettings::from_env()?;
    let pool = open_role_pool(DbRole::MailSyncWorker).await?;
    let destination = std::env::var("GETRICH_NYLAS_WEBHOOK_DESTINATION_ID")
        .or_else(|_| std::env::var("NYLAS_WEBHOOK_DESTINATION_ID"))
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());

    let (stop, stopping) = watch::channel(false);
    let mut worker = Box::pin(mail_worker::run(
        pool,
        settings,
        destination,
        stopping,
        None,
    ));
    tokio::select! {
        result = &mut worker => result?,
        _ = mail_worker::shutdown_signal() => { let _ = stop.send(true); worker.await?; }
    }
    Ok(())
}
