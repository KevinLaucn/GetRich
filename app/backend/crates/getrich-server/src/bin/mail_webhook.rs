use getrich_server::public_mail::webhook;

#[tokio::main]
async fn main() {
    if let Err(error) = webhook::run_legacy().await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
