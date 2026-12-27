-- A PIN is only an alternative step-up for the saved Vaultwarden password,
-- never a general GetRich credential. Configuration changes invalidate it.
CREATE TABLE facai.vaultwarden_unlock_pin (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision uuid NOT NULL,
    owner text NOT NULL,
    generation uuid NOT NULL,
    verifier text NOT NULL CHECK (length(verifier) = 64),
    failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5)
);
REVOKE ALL ON facai.vaultwarden_unlock_pin FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON facai.vaultwarden_unlock_pin TO getrich_mail_app;

-- Record an authorized PIN configuration attempt without pretending that any
-- credential was returned to the caller or recording PIN values.
ALTER TABLE facai.credential_access_audit
    DROP CONSTRAINT credential_access_audit_outcome_check,
    ADD CONSTRAINT credential_access_audit_outcome_check CHECK (
        outcome IN ('missing_password','verification_failed','rate_limited','released','not_revealable','configuration_changed','not_configured','storage_unavailable','configuration_authorized')
    );


-- Recovery attempts belong to the saved connection, not to a transient nonce,
-- PIN generation or session. A PIN lock never blocks master-password recovery.
ALTER TABLE facai.vaultwarden_connection
    ADD COLUMN pin_recovery_attempts int NOT NULL DEFAULT 0 CHECK (pin_recovery_attempts BETWEEN 0 AND 5),
    ADD COLUMN pin_recovery_until timestamptz;
