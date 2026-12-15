use getrich_server::public_mail::pixel;

#[tokio::main]
async fn main() {
    if let Err(error) = pixel::run_legacy().await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
