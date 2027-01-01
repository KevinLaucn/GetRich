pub mod amazon;
pub mod brand_avatar;
pub mod chat_media;
pub mod codex;
pub mod contact_avatar;
pub mod etsy;
pub mod frankfurter;
pub mod gmail;
pub mod google_translate;
pub mod medusa;
pub mod meta;
pub mod oauth;
pub mod outbound;
pub mod shipping;
pub mod threads;
pub mod vaultwarden;
pub mod web_push;
pub mod wechat_ilink;
pub mod whatsapp;
pub mod zernio;

/// Reqwest 0.13 with rustls-no-provider requires a process crypto provider.
/// SQLx and the Tauri updater already use ring; install it idempotently so
/// standalone integration clients, tests and the server use the same provider.
/// Certificate and hostname validation remain enabled.
pub fn http_client_builder() -> reqwest::ClientBuilder {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        #[expect(
            deprecated,
            reason = "Keep the existing ring provider shared by SQLx and Tauri; post-quantum TLS is a separate migration"
        )]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
}

#[cfg(test)]
mod http_client_tests {
    #[test]
    fn standalone_clients_install_provider_before_concurrent_builds() {
        let handles: Vec<_> = (0..8)
            .map(|_| std::thread::spawn(|| super::http_client_builder().build().unwrap()))
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }
}
