use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use rand::RngCore;
use regex::Regex;
use scrypt::{Params as ScryptParams, scrypt};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;
use subtle::ConstantTimeEq;

use crate::error::CoreError;

const VERSION: &str = "v1";
const MAX_SECRET_BYTES: usize = 65536;

static VALID_CONTEXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$").unwrap());
static VERIFIER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([a-f0-9]{32}):([a-f0-9]{64})$").unwrap());

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone)]
pub struct EncryptionContext<'a> {
    pub purpose: &'a str,
    pub workspace_id: &'a str,
    pub record_id: &'a str,
}

impl<'a> EncryptionContext<'a> {
    fn aad_bytes(&self) -> Result<Vec<u8>, CoreError> {
        for part in [self.purpose, self.workspace_id, self.record_id] {
            if !VALID_CONTEXT_RE.is_match(part) {
                return Err(CoreError::InvalidEncryptionContext);
            }
        }
        let payload = serde_json::json!([
            "facai-credentials",
            VERSION,
            self.purpose,
            self.workspace_id,
            self.record_id
        ]);
        serde_json::to_vec(&payload).map_err(|_| CoreError::InvalidEncryptionContext)
    }
}

#[derive(Clone)]
pub struct CredentialCrypto {
    key: [u8; 32],
    key_id: String,
}

impl CredentialCrypto {
    /// Load from encoded base64url string (43 chars representing 32 bytes).
    pub fn from_encoded(encoded: &str) -> Result<Self, CoreError> {
        let trimmed = encoded.trim();
        if trimmed.len() != 43 {
            return Err(CoreError::InvalidMasterKey);
        }
        let decoded = URL_SAFE_NO_PAD
            .decode(trimmed)
            .map_err(|_| CoreError::InvalidMasterKey)?;
        if decoded.len() != 32 || URL_SAFE_NO_PAD.encode(&decoded) != trimmed {
            return Err(CoreError::InvalidMasterKey);
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&decoded);
        let key_hash = Sha256::digest(key);
        let key_id = hex::encode(&key_hash[..12]); // 24 hex chars
        Ok(Self { key, key_id })
    }

    pub fn from_env_or_file(
        direct: Option<&str>,
        file_path: Option<&str>,
    ) -> Result<Self, CoreError> {
        let direct = direct.map(str::trim).filter(|s| !s.is_empty());
        let file_path = file_path.map(str::trim).filter(|s| !s.is_empty());
        match (direct, file_path) {
            (Some(val), None) => Self::from_encoded(val),
            (None, Some(path)) => {
                let content =
                    std::fs::read_to_string(path).map_err(|_| CoreError::InvalidMasterKey)?;
                Self::from_encoded(&content)
            }
            _ => Err(CoreError::MasterKeySourceConflict),
        }
    }

    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    /// Compatible with Node's:
    /// `createHmac('sha256', key).update(JSON.stringify(['facai-stable-id', purpose, ...parts])).digest('hex')`
    pub fn stable_id(&self, purpose: &str, parts: &[&str]) -> String {
        let mut arr = Vec::with_capacity(2 + parts.len());
        arr.push("facai-stable-id");
        arr.push(purpose);
        arr.extend_from_slice(parts);
        let json = serde_json::to_string(&arr).expect("json array serialization");
        let mut mac =
            <HmacSha256 as Mac>::new_from_slice(&self.key).expect("HMAC accepts 32-byte key");
        mac.update(json.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    pub fn encrypt(
        &self,
        plaintext: &str,
        context: &EncryptionContext<'_>,
    ) -> Result<String, CoreError> {
        if plaintext.is_empty() || plaintext.len() > MAX_SECRET_BYTES {
            return Err(CoreError::InvalidPlaintextSize);
        }
        let aad = context.aad_bytes()?;
        let mut nonce_bytes = [0u8; 12];
        rand::rng().fill_bytes(&mut nonce_bytes);

        let cipher =
            Aes256Gcm::new_from_slice(&self.key).map_err(|_| CoreError::InvalidMasterKey)?;
        let nonce = Nonce::from_slice(&nonce_bytes);
        let encrypted = cipher
            .encrypt(
                nonce,
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: &aad,
                },
            )
            .map_err(|_| CoreError::InvalidMasterKey)?;

        if encrypted.len() < 16 {
            return Err(CoreError::InvalidMasterKey);
        }
        let split_at = encrypted.len() - 16;
        let (ciphertext, tag) = encrypted.split_at(split_at);

        Ok(format!(
            "{}.{}.{}.{}.{}",
            VERSION,
            self.key_id,
            URL_SAFE_NO_PAD.encode(nonce_bytes),
            URL_SAFE_NO_PAD.encode(tag),
            URL_SAFE_NO_PAD.encode(ciphertext),
        ))
    }

    pub fn decrypt(
        &self,
        envelope: &str,
        context: &EncryptionContext<'_>,
    ) -> Result<String, CoreError> {
        let aad = context.aad_bytes()?;
        if envelope.len() > 88000 {
            return Err(CoreError::InvalidEncryptedEnvelope);
        }
        let parts: Vec<&str> = envelope.split('.').collect();
        if parts.len() != 5 || parts[0] != VERSION || parts[1] != self.key_id {
            return Err(CoreError::DecryptionFailed);
        }
        let nonce_bytes = decode_b64u(parts[2], Some(12))?;
        let tag_bytes = decode_b64u(parts[3], Some(16))?;
        let ct_bytes = decode_b64u(parts[4], None)?;
        if ct_bytes.len() > MAX_SECRET_BYTES {
            return Err(CoreError::DecryptionFailed);
        }

        let mut combined = Vec::with_capacity(ct_bytes.len() + tag_bytes.len());
        combined.extend_from_slice(&ct_bytes);
        combined.extend_from_slice(&tag_bytes);

        let cipher =
            Aes256Gcm::new_from_slice(&self.key).map_err(|_| CoreError::DecryptionFailed)?;
        let nonce = Nonce::from_slice(&nonce_bytes);
        let plaintext = cipher
            .decrypt(
                nonce,
                Payload {
                    msg: &combined,
                    aad: &aad,
                },
            )
            .map_err(|_| CoreError::DecryptionFailed)?;

        String::from_utf8(plaintext).map_err(|_| CoreError::DecryptionFailed)
    }
}

fn decode_b64u(value: &str, expected_len: Option<usize>) -> Result<Vec<u8>, CoreError> {
    if value.is_empty()
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(CoreError::DecryptionFailed);
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| CoreError::DecryptionFailed)?;
    if let Some(len) = expected_len
        && decoded.len() != len
    {
        return Err(CoreError::DecryptionFailed);
    }
    if URL_SAFE_NO_PAD.encode(&decoded) != value {
        return Err(CoreError::DecryptionFailed);
    }
    Ok(decoded)
}

/// Verify administrator password against `salt:digest` generated by `scripts/admin-password-verifier.mjs`.
/// Node uses `scrypt(JSON.stringify([email, password]), salt, 32, { N: 32768, r: 8, p: 1 })`.
/// Note: in Node's `crypto.scrypt`, the `salt` string is passed as UTF-8 bytes of the 32-char hex string.
pub fn verify_scrypt_password(
    email: &str,
    password: &str,
    verifier: &str,
) -> Result<bool, CoreError> {
    let caps = VERIFIER_RE
        .captures(verifier.trim())
        .ok_or(CoreError::InvalidPasswordVerifier)?;
    let salt = caps.get(1).unwrap().as_str();
    let expected_hex = caps.get(2).unwrap().as_str();
    let expected_bytes =
        hex::decode(expected_hex).map_err(|_| CoreError::InvalidPasswordVerifier)?;

    let input = serde_json::to_string(&[email, password])
        .map_err(|_| CoreError::InvalidPasswordVerifier)?;
    // N = 32768 = 2^15, r = 8, p = 1
    let params = ScryptParams::new(15, 8, 1, 32).map_err(|_| CoreError::InvalidPasswordVerifier)?;
    let mut derived = [0u8; 32];
    scrypt(input.as_bytes(), salt.as_bytes(), &params, &mut derived)
        .map_err(|_| CoreError::InvalidPasswordVerifier)?;

    Ok(bool::from(derived.ct_eq(&expected_bytes)))
}

pub fn is_valid_verifier(verifier: &str) -> bool {
    VERIFIER_RE.is_match(verifier.trim())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_id_and_crypto_roundtrip() {
        let key_b64 = URL_SAFE_NO_PAD.encode([7u8; 32]);
        let crypto = CredentialCrypto::from_encoded(&key_b64).unwrap();
        let id = crypto.stable_id("mail-account", &["app1", "grant1"]);
        // Frozen interoperability vectors from the pre-Rust credential format.
        assert_eq!(
            id,
            "7d6b92649f44e163e4e9a328aa3b59a21fb21e55dac6e2bf76cf4b1837432d74"
        );

        let ctx = EncryptionContext {
            purpose: "web-push",
            workspace_id: "ws-1",
            record_id: "rec-1",
        };
        let fixture = "v1.4bb06f8e4e3a7715d201d573.AQEBAQEBAQEBAQEB.CbUzdDT-gckum-xn8kA6dQ.EIjxw-XNiSO-urBYUEcRSMSUdZA";
        assert_eq!(
            crypto.decrypt(fixture, &ctx).unwrap(),
            "fixture-only payload"
        );
        let env = crypto.encrypt("secret-payload", &ctx).unwrap();
        let dec = crypto.decrypt(&env, &ctx).unwrap();
        assert_eq!(dec, "secret-payload");

        let bad_ctx = EncryptionContext {
            purpose: "web-push",
            workspace_id: "ws-2",
            record_id: "rec-1",
        };
        assert!(crypto.decrypt(&env, &bad_ctx).is_err());
    }

    #[test]
    fn scrypt_verifier_matches_node_format() {
        // Test verifying a password generated with same parameters:
        let email = "admin@example.test";
        let password = "correct-horse-battery-staple";
        let salt = "0123456789abcdef0123456789abcdef";
        let input = serde_json::to_string(&[email, password]).unwrap();
        let params = ScryptParams::new(15, 8, 1, 32).unwrap();
        let mut out = [0u8; 32];
        scrypt(input.as_bytes(), salt.as_bytes(), &params, &mut out).unwrap();
        let verifier = format!("{}:{}", salt, hex::encode(out));

        assert!(verify_scrypt_password(email, password, &verifier).unwrap());
        assert!(!verify_scrypt_password(email, "wrong", &verifier).unwrap());
    }
}
