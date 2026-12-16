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
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand::RngCore;
use reqwest::redirect::Policy;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::Duration;
use url::Url;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone)]
pub struct VapidConfig {
    pub subject: String,
    pub public_key: String,
    pub private_key: String,
}

#[derive(Debug, Deserialize)]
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
    bytes.len() == size && URL_SAFE_NO_PAD.encode(&bytes) == value
}

pub async fn load_web_push_vapid(path: &str) -> Result<VapidConfig, String> {
    let raw = tokio::fs::read_to_string(path)
        .await
        .map_err(|_| "Invalid Web Push keys.".to_string())?;
    let parsed: VapidFileJson =
        serde_json::from_str(&raw).map_err(|_| "Invalid Web Push keys.".to_string())?;
    let subject = parsed.subject.unwrap_or_default();
    let public_key = parsed.public_key.unwrap_or_default();
    let private_key = parsed.private_key.unwrap_or_default();

    if !subject.starts_with("mailto:")
        || !subject["mailto:".len()..].contains('@')
        || !is_b64u_len(&public_key, 65)
        || !is_b64u_len(&private_key, 32)
    {
        return Err("Invalid Web Push keys.".to_string());
    }

    let priv_bytes = URL_SAFE_NO_PAD
        .decode(&private_key)
        .map_err(|_| "Invalid Web Push keys.".to_string())?;
    let secret =
        SecretKey::from_slice(&priv_bytes).map_err(|_| "Invalid Web Push keys.".to_string())?;
    let derived_pub = secret.public_key().to_encoded_point(false);
    if URL_SAFE_NO_PAD.encode(derived_pub.as_bytes()) != public_key {
        return Err("Invalid Web Push keys.".to_string());
    }

    Ok(VapidConfig {
        subject,
        public_key,
        private_key,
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
    let prk = prk_mac.finalize().into_bytes();

    let mut out = Vec::with_capacity(len);
    let mut t = Vec::new();
    let mut counter = 1u8;
    while out.len() < len {
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&prk).expect("HMAC key");
        mac.update(&t);
        mac.update(info);
        mac.update(&[counter]);
        t = mac.finalize().into_bytes().to_vec();
        out.extend_from_slice(&t);
        counter += 1;
    }
    out.truncate(len);
    out
}

pub fn build_web_push_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Encrypt payload using RFC 8291 (aes128gcm) and send with VAPID JWT authorization.
pub async fn send_web_push(
    vapid: &VapidConfig,
    subscription: &PushSubscription,
    payload: &serde_json::Value,
    topic: Option<&str>,
) -> &'static str {
    let client = build_web_push_client();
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
    let Some(approved) = validate_push_subscription(subscription) else {
        return "gone";
    };
    let Ok(endpoint_url) = Url::parse(&approved.endpoint) else {
        return "gone";
    };
    let Some(host) = endpoint_url.host_str() else {
        return "gone";
    };
    let aud = format!("https://{host}");

    let Ok(priv_bytes) = URL_SAFE_NO_PAD.decode(&vapid.private_key) else {
        return "failed";
    };
    let Ok(signing_key) = SigningKey::from_slice(&priv_bytes) else {
        return "failed";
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
        return "gone";
    };
    let Ok(ua_pub) = PublicKey::from_sec1_bytes(&ua_pub_bytes) else {
        return "gone";
    };
    let Ok(auth_secret) = URL_SAFE_NO_PAD.decode(&approved.keys.auth) else {
        return "gone";
    };

    let eph_secret = EphemeralSecret::random(&mut p256::elliptic_curve::rand_core::OsRng);
    let as_pub = eph_secret.public_key().to_encoded_point(false);
    let shared = eph_secret.diffie_hellman(&ua_pub);

    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);

    let mut key_info = Vec::with_capacity(14 + ua_pub_bytes.len() + as_pub.as_bytes().len());
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(&ua_pub_bytes);
    key_info.extend_from_slice(as_pub.as_bytes());

    let ikm = hkdf_sha256(&auth_secret, shared.raw_secret_bytes(), &key_info, 32);
    let cek = hkdf_sha256(&salt, &ikm, b"Content-Encoding: aes128gcm\0", 16);
    let nonce_bytes = hkdf_sha256(&salt, &ikm, b"Content-Encoding: nonce\0", 12);

    let payload_bytes = serde_json::to_vec(payload).unwrap_or_default();
    let mut plaintext = Vec::with_capacity(payload_bytes.len() + 1);
    plaintext.extend_from_slice(&payload_bytes);
    plaintext.push(0x02); // final record delimiter

    let Ok(cipher) = Aes128Gcm::new_from_slice(&cek) else {
        return "failed";
    };
    let Ok(ciphertext) = cipher.encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_slice())
    else {
        return "failed";
    };

    let mut body = Vec::with_capacity(16 + 4 + 1 + as_pub.as_bytes().len() + ciphertext.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&4096u32.to_be_bytes());
    body.push(as_pub.as_bytes().len() as u8);
    body.extend_from_slice(as_pub.as_bytes());
    body.extend_from_slice(&ciphertext);

    let mut req = client
        .post(&approved.endpoint)
        .timeout(Duration::from_secs(5))
        .header("TTL", "300")
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        .header(
            "Authorization",
            format!("vapid t={jwt}, k={}", vapid.public_key),
        )
        .body(body);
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
