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
use zeroize::{Zeroize, Zeroizing};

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
    encryption_key: [u8; 32],
    stable_id_key: [u8; 32],
    visitor_signing_key: [u8; 32],
    key_id: String,
    separated: bool,
}

impl Drop for CredentialCrypto {
    fn drop(&mut self) {
        self.encryption_key.zeroize();
        self.stable_id_key.zeroize();
        self.visitor_signing_key.zeroize();
    }
}

/// Non-secret fingerprints for the offline cutover/startup invariant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialKeyIds {
    pub encryption: String,
    pub stable_id: String,
    pub visitor_signing: String,
}

fn decode_key(encoded: &str) -> Result<[u8; 32], CoreError> {
    let trimmed = encoded.trim();
    if trimmed.len() != 43 {
        return Err(CoreError::InvalidMasterKey);
    }
    let decoded = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(trimmed)
            .map_err(|_| CoreError::InvalidMasterKey)?,
    );
    if decoded.len() != 32 || URL_SAFE_NO_PAD.encode(decoded.as_slice()) != trimmed {
        return Err(CoreError::InvalidMasterKey);
    }
    decoded
        .as_slice()
        .try_into()
        .map_err(|_| CoreError::InvalidMasterKey)
}

fn key_id(key: &[u8; 32]) -> String {
    let key_hash = Sha256::digest(key);
    hex::encode(&key_hash[..12])
}

fn stable_id_digest(key: &[u8; 32], purpose: &str, parts: &[&str]) -> [u8; 32] {
    let mut arr = Vec::with_capacity(2 + parts.len());
    arr.push("facai-stable-id");
    arr.push(purpose);
    arr.extend_from_slice(parts);
    let json = serde_json::to_string(&arr).expect("json array serialization");
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts 32-byte key");
    mac.update(json.as_bytes());
    mac.finalize().into_bytes().into()
}

fn source_key(direct: Option<&str>, file_path: Option<&str>) -> Result<[u8; 32], CoreError> {
    let direct = direct.map(str::trim).filter(|s| !s.is_empty());
    let file_path = file_path.map(str::trim).filter(|s| !s.is_empty());
    match (direct, file_path) {
        (Some(val), None) => decode_key(val),
        (None, Some(path)) => {
            let content = Zeroizing::new(
                std::fs::read_to_string(path).map_err(|_| CoreError::InvalidMasterKey)?,
            );
            decode_key(&content)
        }
        _ => Err(CoreError::MasterKeySourceConflict),
    }
}

pub fn legacy_visitor_signing_key_encoded(original_master: &str) -> Result<String, CoreError> {
    let key = Zeroizing::new(decode_key(original_master)?);
    // Legacy web visitor HMAC uses the 64 ASCII hex characters of this digest.
    Ok(URL_SAFE_NO_PAD.encode(stable_id_digest(&key, "website-visitor-token-v1", &[])))
}

impl CredentialCrypto {
    /// Existing installations may retain their original one-key config until
    /// the explicit offline cutover. No fallback decryption key is retained.
    pub fn from_encoded(encoded: &str) -> Result<Self, CoreError> {
        Ok(Self::from_legacy_key(decode_key(encoded)?))
    }

    fn from_legacy_key(key: [u8; 32]) -> Self {
        Self {
            encryption_key: key,
            stable_id_key: key,
            visitor_signing_key: stable_id_digest(&key, "website-visitor-token-v1", &[]),
            key_id: key_id(&key),
            separated: false,
        }
    }

    pub fn from_separated_encoded(
        encryption: &str,
        stable_id: &str,
        visitor_signing: &str,
    ) -> Result<Self, CoreError> {
        Self::from_separated_keys(
            decode_key(encryption)?,
            decode_key(stable_id)?,
            decode_key(visitor_signing)?,
        )
    }

    fn from_separated_keys(
        encryption_key: [u8; 32],
        stable_id_key: [u8; 32],
        visitor_signing_key: [u8; 32],
    ) -> Result<Self, CoreError> {
        if encryption_key == stable_id_key
            || encryption_key == visitor_signing_key
            || stable_id_key == visitor_signing_key
        {
            return Err(CoreError::InvalidMasterKey);
        }
        Ok(Self {
            key_id: key_id(&encryption_key),
            encryption_key,
            stable_id_key,
            visitor_signing_key,
            separated: true,
        })
    }

    pub fn from_env_or_file(
        direct: Option<&str>,
        file_path: Option<&str>,
    ) -> Result<Self, CoreError> {
        Ok(Self::from_legacy_key(source_key(direct, file_path)?))
    }

    /// Runtime accepts exactly one source per responsibility. All three
    /// separated keys are required together; partial config is an error.
    pub fn from_runtime_sources(
        encryption: (Option<&str>, Option<&str>),
        stable: (Option<&str>, Option<&str>),
        signing: (Option<&str>, Option<&str>),
    ) -> Result<Self, CoreError> {
        let encryption_key = source_key(encryption.0, encryption.1)?;
        let supplied = |pair: (Option<&str>, Option<&str>)| {
            pair.0.is_some_and(|x| !x.trim().is_empty())
                || pair.1.is_some_and(|x| !x.trim().is_empty())
        };
        match (supplied(stable), supplied(signing)) {
            (false, false) => Ok(Self::from_legacy_key(encryption_key)),
            (true, true) => Self::from_separated_keys(
                encryption_key,
                source_key(stable.0, stable.1)?,
                source_key(signing.0, signing.1)?,
            ),
            _ => Err(CoreError::MasterKeySourceConflict),
        }
    }

    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    pub fn key_ids(&self) -> CredentialKeyIds {
        CredentialKeyIds {
            encryption: self.key_id.clone(),
            stable_id: key_id(&self.stable_id_key),
            visitor_signing: key_id(&self.visitor_signing_key),
        }
    }

    pub fn is_separated(&self) -> bool {
        self.separated
    }

    /// Preserve the original stable ID algorithm and its dedicated key.
    pub fn stable_id(&self, purpose: &str, parts: &[&str]) -> String {
        hex::encode(stable_id_digest(&self.stable_id_key, purpose, parts))
    }

    /// Compare a freshly supplied vault master password with the saved secret,
    /// without timing-dependent comparison of its contents or length.
    pub fn verify_vaultwarden_master_password(&self, supplied: &str, stored: &str) -> bool {
        bool::from(Sha256::digest(supplied.as_bytes()).ct_eq(&Sha256::digest(stored.as_bytes())))
    }

    /// A dedicated HMAC domain makes a six-digit vault PIN verifier safe from
    /// offline enumeration by a database-only attacker. The random generation
    /// and configuration revision bind it to this particular setup.
    pub fn vaultwarden_pin_verifier(
        &self,
        owner: &str,
        revision: &str,
        generation: &str,
        pin: &str,
    ) -> String {
        self.stable_id(
            "vaultwarden-unlock-pin",
            &[owner, revision, generation, pin],
        )
    }

    pub fn verify_vaultwarden_pin(
        &self,
        owner: &str,
        revision: &str,
        generation: &str,
        pin: &str,
        verifier: &str,
    ) -> bool {
        bool::from(
            self.vaultwarden_pin_verifier(owner, revision, generation, pin)
                .as_bytes()
                .ct_eq(verifier.as_bytes()),
        )
    }

    /// Existing visitor signatures used the digest's ASCII hex string as HMAC
    /// key. Keep that byte-level encoding for migration without invalidating
    /// issued visitor credentials; independent key material owns this purpose.
    pub fn visitor_signing_secret(&self) -> String {
        hex::encode(self.visitor_signing_key)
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

        let cipher = Aes256Gcm::new_from_slice(&self.encryption_key)
            .map_err(|_| CoreError::InvalidMasterKey)?;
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

        let cipher = Aes256Gcm::new_from_slice(&self.encryption_key)
            .map_err(|_| CoreError::DecryptionFailed)?;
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
    fn separated_keys_preserve_legacy_ids_and_signing_but_not_old_aead() {
        let old_key = URL_SAFE_NO_PAD.encode([7u8; 32]);
        let new_key = URL_SAFE_NO_PAD.encode([8u8; 32]);
        let signing = legacy_visitor_signing_key_encoded(&old_key).unwrap();
        let old = CredentialCrypto::from_encoded(&old_key).unwrap();
        let new = CredentialCrypto::from_separated_encoded(&new_key, &old_key, &signing).unwrap();
        assert!(new.is_separated());
        assert_eq!(
            old.stable_id("mail-account", &["gmail", "fixture"]),
            new.stable_id("mail-account", &["gmail", "fixture"])
        );
        assert_eq!(
            old.stable_id("website-visitor-token-v1", &[]),
            new.visitor_signing_secret()
        );
        assert_eq!(old.visitor_signing_secret(), new.visitor_signing_secret());
        assert_ne!(old.key_id(), new.key_id());
        assert_eq!(old.key_ids().stable_id, new.key_ids().stable_id);
        assert_eq!(old.key_ids().visitor_signing, new.key_ids().visitor_signing);
        let ctx = EncryptionContext {
            purpose: "integration-settings",
            workspace_id: "studio",
            record_id: "gmail",
        };
        let before = old.encrypt("synthetic credential", &ctx).unwrap();
        let after = new
            .encrypt(&old.decrypt(&before, &ctx).unwrap(), &ctx)
            .unwrap();
        assert!(new.decrypt(&before, &ctx).is_err());
        assert!(old.decrypt(&after, &ctx).is_err());
        assert_eq!(new.decrypt(&after, &ctx).unwrap(), "synthetic credential");
        assert!(CredentialCrypto::from_separated_encoded(&old_key, &old_key, &signing).is_err());
        assert!(
            CredentialCrypto::from_runtime_sources(
                (Some(&old_key), None),
                (Some(&old_key), None),
                (None, None)
            )
            .is_err()
        );
        assert!(
            CredentialCrypto::from_runtime_sources(
                (Some(&old_key), Some("unused")),
                (None, None),
                (None, None)
            )
            .is_err()
        );
        assert!(
            CredentialCrypto::from_runtime_sources((None, None), (None, None), (None, None))
                .is_err()
        );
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
