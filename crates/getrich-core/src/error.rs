use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("Configure exactly one server-side master key source.")]
    MasterKeySourceConflict,

    #[error("Invalid application master key: expected 32 bytes encoded as base64url.")]
    InvalidMasterKey,

    #[error("Invalid credential encryption context.")]
    InvalidEncryptionContext,

    #[error("Invalid credential plaintext size.")]
    InvalidPlaintextSize,

    #[error("Invalid encrypted credential.")]
    InvalidEncryptedEnvelope,

    #[error("Credential decryption failed.")]
    DecryptionFailed,

    #[error("Invalid password verifier format.")]
    InvalidPasswordVerifier,

    #[error("Invalid input: {0}")]
    Validation(String),
}
