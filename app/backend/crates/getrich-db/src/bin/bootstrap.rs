use getrich_db::bootstrap::bootstrap_from_env;
use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    match bootstrap_from_env().await {
        Ok(report) => {
            println!(
                "Database ready: {} migrations applied, {} already recorded; service roles ready.",
                report.applied, report.already_applied
            );
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
