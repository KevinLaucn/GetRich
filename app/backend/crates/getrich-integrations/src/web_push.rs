use aes_gcm::{
    Aes128Gcm, Nonce,
    aead::{Aead, KeyInit},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use getrich_core::contracts::PushSubscription;
use hmac::{Hmac, Mac};
use p256::ecdh::EphemeralSecret;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::elliptic_curve::{Generate, sec1::ToSec1Point};
use p256::{PublicKey, SecretKey};
use rand::RngCore;
use reqwest::redirect::Policy;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;
use url::Url;
use zeroize::{Zeroize, Zeroizing};

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
pub struct VapidConfig {
    pub subject: String,
    pub public_key: String,
    pub private_key: String,
}

impl std::fmt::Debug for VapidConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VapidConfig")
            .field("private_key", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl Drop for VapidConfig {
    fn drop(&mut self) {
        self.private_key.zeroize();
    }
}

#[derive(Deserialize)]
struct VapidFileJson {
    subject: Option<String>,
    #[serde(rename = "publicKey")]
    public_key: Option<String>,
    #[serde(rename = "privateKey")]
    private_key: Option<String>,
}

fn is_b64u_len(value: &str, size: usize) -> bool {
    if value.is_empty()
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return false;
    }
    let Ok(bytes) = URL_SAFE_NO_PAD.decode(value) else {
        return false;
    };
    let bytes = Zeroizing::new(bytes);
    bytes.len() == size && Zeroizing::new(URL_SAFE_NO_PAD.encode(&*bytes)).as_str() == value
}

pub async fn load_web_push_vapid(path: &str) -> Result<VapidConfig, String> {
    let raw = Zeroizing::new(
        tokio::fs::read_to_string(path)
            .await
            .map_err(|_| "Invalid Web Push keys.".to_string())?,
    );
    let parsed: VapidFileJson =
        serde_json::from_str(&raw).map_err(|_| "Invalid Web Push keys.".to_string())?;
    let subject = parsed.subject.unwrap_or_default();
    let public_key = parsed.public_key.unwrap_or_default();
    let mut private_key = Zeroizing::new(parsed.private_key.unwrap_or_default());

    if !subject.starts_with("mailto:")
        || !subject["mailto:".len()..].contains('@')
        || !is_b64u_len(&public_key, 65)
        || !is_b64u_len(&private_key, 32)
    {
        return Err("Invalid Web Push keys.".to_string());
    }

    let priv_bytes = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(private_key.as_bytes())
            .map_err(|_| "Invalid Web Push keys.".to_string())?,
    );
    let secret =
        SecretKey::from_slice(&priv_bytes).map_err(|_| "Invalid Web Push keys.".to_string())?;
    let derived_pub = secret.public_key().to_sec1_point(false);
    if URL_SAFE_NO_PAD.encode(derived_pub.as_bytes()) != public_key {
        return Err("Invalid Web Push keys.".to_string());
    }

    Ok(VapidConfig {
        subject,
        public_key,
        private_key: std::mem::take(&mut *private_key),
    })
}

pub fn validate_push_subscription(sub: &PushSubscription) -> Option<PushSubscription> {
    let url = Url::parse(&sub.endpoint).ok()?;
    let host = url.host_str()?;
    let approved = ((host == "fcm.googleapis.com" || host == "updates.push.services.mozilla.com")
        && url.path().starts_with('/'))
        || host == "web.push.apple.com"
        || host.ends_with(".push.apple.com")
        || host.ends_with(".notify.windows.com");

    if !approved
        || url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || sub.endpoint.len() > 2048
        || !is_b64u_len(&sub.keys.p256dh, 65)
        || !is_b64u_len(&sub.keys.auth, 16)
        || !sub.keys.p256dh.starts_with('B')
    {
        return None;
    }

    let p256dh_bytes = URL_SAFE_NO_PAD.decode(&sub.keys.p256dh).ok()?;
    let _peer_pub = PublicKey::from_sec1_bytes(&p256dh_bytes).ok()?;

    Some(PushSubscription {
        endpoint: url.to_string(),
        expiration_time: sub.expiration_time,
        keys: sub.keys.clone(),
    })
}

pub fn valid_push_timezone(value: &str) -> Option<String> {
    if value.is_empty()
        || value.len() > 80
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'/' | b'-'))
    {
        return None;
    }
    Some(value.to_string())
}

pub fn push_endpoint_digest(endpoint: &str) -> String {
    hex::encode(Sha256::digest(endpoint.as_bytes()))
}

fn hkdf_sha256(salt: &[u8], ikm: &[u8], info: &[u8], len: usize) -> Vec<u8> {
    let mut prk_mac = <HmacSha256 as Mac>::new_from_slice(salt).expect("HMAC key");
    prk_mac.update(ikm);
    let mut prk = prk_mac.finalize().into_bytes();

    let mut out = Vec::with_capacity(len);
    let mut t = Zeroizing::new(Vec::new());
    let mut counter = 1u8;
    while out.len() < len {
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&prk).expect("HMAC key");
        mac.update(&t);
        mac.update(info);
        mac.update(&[counter]);
        let mut block = mac.finalize().into_bytes();
        t = Zeroizing::new(block.to_vec());
        block[..].zeroize();
        out.extend_from_slice(&t);
        counter += 1;
    }
    out.truncate(len);
    prk[..].zeroize();
    out
}

pub fn build_web_push_client() -> Result<reqwest::Client, reqwest::Error> {
    crate::http_client_builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
}

struct PreparedWebPush {
    endpoint: String,
    authorization: String,
    body: Vec<u8>,
}

// Construct and validate the complete wire request before transport. This is
// kept separate so historical VAPID keys and RFC8291 payloads can be verified
// without contacting a real push endpoint.
fn prepare_web_push(
    vapid: &VapidConfig,
    subscription: &PushSubscription,
    payload: &serde_json::Value,
) -> Result<PreparedWebPush, &'static str> {
    let Some(approved) = validate_push_subscription(subscription) else {
        return Err("gone");
    };
    let Ok(endpoint_url) = Url::parse(&approved.endpoint) else {
        return Err("gone");
    };
    let Some(host) = endpoint_url.host_str() else {
        return Err("gone");
    };
    let aud = format!("https://{host}");

    let Ok(priv_bytes) = URL_SAFE_NO_PAD.decode(&vapid.private_key) else {
        return Err("failed");
    };
    let priv_bytes = Zeroizing::new(priv_bytes);
    let Ok(signing_key) = SigningKey::from_slice(&priv_bytes) else {
        return Err("failed");
    };

    // Build VAPID JWT
    let exp = chrono::Utc::now().timestamp() + 12 * 3600;
    let header_b64 = URL_SAFE_NO_PAD.encode(r#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = serde_json::json!({
        "aud": aud,
        "exp": exp,
        "sub": vapid.subject,
    });
    let claims_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
    let signing_input = format!("{header_b64}.{claims_b64}");
    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
    let jwt = format!("{signing_input}.{sig_b64}");

    // Encrypt RFC 8291 aes128gcm
    let Ok(ua_pub_bytes) = URL_SAFE_NO_PAD.decode(&approved.keys.p256dh) else {
        return Err("gone");
    };
    let Ok(ua_pub) = PublicKey::from_sec1_bytes(&ua_pub_bytes) else {
        return Err("gone");
    };
    let Ok(auth_secret) = URL_SAFE_NO_PAD.decode(&approved.keys.auth) else {
        return Err("gone");
    };

    let auth_secret = Zeroizing::new(auth_secret);
    let Ok(eph_secret) = EphemeralSecret::try_generate() else {
        return Err("failed");
    };
    let as_pub = eph_secret.public_key().to_sec1_point(false);
    let shared = eph_secret.diffie_hellman(&ua_pub);

    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);

    let mut key_info = Vec::with_capacity(14 + ua_pub_bytes.len() + as_pub.as_bytes().len());
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(&ua_pub_bytes);
    key_info.extend_from_slice(as_pub.as_bytes());

    let ikm = Zeroizing::new(hkdf_sha256(
        &auth_secret,
        shared.raw_secret_bytes(),
        &key_info,
        32,
    ));
    let cek = Zeroizing::new(hkdf_sha256(
        &salt,
        &ikm,
        b"Content-Encoding: aes128gcm\0",
        16,
    ));
    let nonce_bytes = Zeroizing::new(hkdf_sha256(&salt, &ikm, b"Content-Encoding: nonce\0", 12));

    let payload_bytes = Zeroizing::new(serde_json::to_vec(payload).unwrap_or_default());
    let mut plaintext = Zeroizing::new(Vec::with_capacity(payload_bytes.len() + 1));
    plaintext.extend_from_slice(&payload_bytes);
    plaintext.push(0x02); // final record delimiter

    let Ok(cipher) = Aes128Gcm::new_from_slice(&cek) else {
        return Err("failed");
    };
    let Ok(ciphertext) = cipher.encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_slice())
    else {
        return Err("failed");
    };

    let mut body = Vec::with_capacity(16 + 4 + 1 + as_pub.as_bytes().len() + ciphertext.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&4096u32.to_be_bytes());
    body.push(as_pub.as_bytes().len() as u8);
    body.extend_from_slice(as_pub.as_bytes());
    body.extend_from_slice(&ciphertext);

    Ok(PreparedWebPush {
        endpoint: approved.endpoint,
        authorization: format!("vapid t={jwt}, k={}", vapid.public_key),
        body,
    })
}

/// Encrypt payload using RFC 8291 (aes128gcm) and send with VAPID JWT authorization.
pub async fn send_web_push(
    vapid: &VapidConfig,
    subscription: &PushSubscription,
    payload: &serde_json::Value,
    topic: Option<&str>,
) -> &'static str {
    let client = match build_web_push_client() {
        Ok(client) => client,
        Err(error) => {
            tracing::warn!(error = %error.without_url(), "Web Push HTTP client initialization failed");
            return "failed";
        }
    };
    send_web_push_with_client(&client, vapid, subscription, payload, topic).await
}

/// Encrypt payload using RFC 8291 (aes128gcm) and send using a shared `reqwest::Client`.
pub async fn send_web_push_with_client(
    client: &reqwest::Client,
    vapid: &VapidConfig,
    subscription: &PushSubscription,
    payload: &serde_json::Value,
    topic: Option<&str>,
) -> &'static str {
    let prepared = match prepare_web_push(vapid, subscription, payload) {
        Ok(prepared) => prepared,
        Err(status) => return status,
    };
    let authorization = Zeroizing::new(prepared.authorization);
    let Ok(mut authorization_header) = reqwest::header::HeaderValue::from_str(&authorization)
    else {
        return "failed";
    };
    authorization_header.set_sensitive(true);
    let mut req = client
        .post(&prepared.endpoint)
        .timeout(Duration::from_secs(5))
        .header("TTL", "300")
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        .header("Authorization", authorization_header)
        .body(prepared.body);
    if let Some(t) = topic {
        req = req.header("Topic", t);
    }

    match req.send().await {
        Ok(res) => {
            let code = res.status().as_u16();
            if (200..300).contains(&code) {
                "sent"
            } else if code == 404 || code == 410 {
                "gone"
            } else if code == 429 || code >= 500 {
                "retry"
            } else {
                "failed"
            }
        }
        Err(_) => "retry",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use getrich_core::contracts::PushSubscriptionKeys;
    use p256::ecdsa::{VerifyingKey, signature::Verifier};

    #[tokio::test]
    async fn existing_vapid_keys_and_browser_payload_wire_format_roundtrip() {
        // Deterministic synthetic key, scalar 1, with its standard P-256
        // generator point. These bytes match the older VAPID file format.
        let mut private = [0u8; 32];
        private[31] = 1;
        let public = hex::decode(concat!(
            "04",
            "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296",
            "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5"
        ))
        .unwrap();
        let mut nonce = [0u8; 16];
        rand::rng().fill_bytes(&mut nonce);
        let path =
            std::env::temp_dir().join(format!("getrich-vapid-fixture-{}.json", hex::encode(nonce)));
        let fixture = serde_json::json!({
            "subject": "mailto:fixture@example.test",
            "privateKey": URL_SAFE_NO_PAD.encode(private),
            "publicKey": URL_SAFE_NO_PAD.encode(&public)
        });
        tokio::fs::write(&path, fixture.to_string()).await.unwrap();
        let loaded = load_web_push_vapid(path.to_str().unwrap()).await;
        tokio::fs::remove_file(&path).await.unwrap();
        let vapid = loaded.unwrap();
        assert_eq!(vapid.public_key, URL_SAFE_NO_PAD.encode(&public));

        // Simulate a browser with an independently stored private key.
        let mut ua_private = [0u8; 32];
        ua_private[31] = 2;
        let ua_secret = SecretKey::from_slice(&ua_private).unwrap();
        let ua_public = ua_secret.public_key().to_sec1_point(false);
        let auth_secret = [7u8; 16];
        let subscription = PushSubscription {
            endpoint: "https://fcm.googleapis.com/fcm/send/fixture".into(),
            expiration_time: None,
            keys: PushSubscriptionKeys {
                p256dh: URL_SAFE_NO_PAD.encode(ua_public.as_bytes()),
                auth: URL_SAFE_NO_PAD.encode(auth_secret),
            },
        };
        let payload = serde_json::json!({"title":"Fixture 中文","body":"mail notice"});
        let prepared = prepare_web_push(&vapid, &subscription, &payload).unwrap();
        assert_eq!(prepared.endpoint, subscription.endpoint);

        // Verify VAPID ES256 signature and claims from the actual outgoing
        // authorization header; only the old public key is needed.
        let (jwt, key) = prepared
            .authorization
            .strip_prefix("vapid t=")
            .unwrap()
            .split_once(", k=")
            .unwrap();
        assert_eq!(key, vapid.public_key);
        let (message, encoded_signature) = jwt.rsplit_once('.').unwrap();
        let signature =
            Signature::from_slice(&URL_SAFE_NO_PAD.decode(encoded_signature).unwrap()).unwrap();
        let verifier = VerifyingKey::from_sec1_bytes(&public).unwrap();
        verifier.verify(message.as_bytes(), &signature).unwrap();
        let (_, claims) = message.split_once('.').unwrap();
        let claims: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
        assert_eq!(claims["sub"], "mailto:fixture@example.test");

        // Browser independently reconstructs the shared secret from the
        // actual RFC 8291 wire header, then decrypts the precise payload.
        let body = &prepared.body;
        let salt = &body[..16];
        assert_eq!(u32::from_be_bytes(body[16..20].try_into().unwrap()), 4096);
        assert_eq!(body[20], 65);
        let ephemeral = &body[21..86];
        let peer = PublicKey::from_sec1_bytes(ephemeral).unwrap();
        let shared = p256::ecdh::diffie_hellman(ua_secret.to_nonzero_scalar(), peer.as_affine());
        let mut key_info = b"WebPush: info\0".to_vec();
        key_info.extend_from_slice(ua_public.as_bytes());
        key_info.extend_from_slice(ephemeral);
        let ikm = hkdf_sha256(&auth_secret, shared.raw_secret_bytes(), &key_info, 32);
        let cek = hkdf_sha256(salt, &ikm, b"Content-Encoding: aes128gcm\0", 16);
        let nonce = hkdf_sha256(salt, &ikm, b"Content-Encoding: nonce\0", 12);
        let cipher = Aes128Gcm::new_from_slice(&cek).unwrap();
        let mut plaintext = cipher
            .decrypt(Nonce::from_slice(&nonce), &body[86..])
            .unwrap();
        assert_eq!(plaintext.pop(), Some(2));
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&plaintext).unwrap(),
            payload
        );
    }
}

#[cfg(test)]
mod vapid_debug_tests {
    use super::*;
    #[test]
    fn vapid_debug_never_exposes_private_key() {
        let vapid = VapidConfig {
            subject: "mailto:fixture@example.test".to_owned(),
            public_key: "public-fixture".to_owned(),
            private_key: "PRIVATE_MARKER".to_owned(),
        };
        assert!(!format!("{vapid:?}").contains("PRIVATE_MARKER"));
    }
}
