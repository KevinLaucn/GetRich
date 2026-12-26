-- Non-secret access audit for explicit credential release. Actor account identifier,
-- integration, configuration revision and outcome only; never credential values.
CREATE TABLE facai.credential_access_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id uuid NOT NULL UNIQUE,
    actor text NOT NULL CHECK (length(actor) BETWEEN 1 AND 320),
    provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
    credential text NOT NULL CHECK (length(credential) BETWEEN 1 AND 96),
    revision uuid NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('missing_password','verification_failed','rate_limited','released','not_revealable','configuration_changed','not_configured','storage_unavailable')),
    occurred_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON facai.credential_access_audit FROM PUBLIC;
REVOKE ALL ON SEQUENCE facai.credential_access_audit_id_seq FROM PUBLIC;
GRANT SELECT ON facai.credential_access_audit TO getrich_mail_app;
GRANT INSERT (request_id, actor, provider, credential, revision, outcome)
    ON facai.credential_access_audit TO getrich_mail_app;
GRANT USAGE ON SEQUENCE facai.credential_access_audit_id_seq TO getrich_mail_app;

-- Application code can enforce the bounded retention policy, not erase arbitrary
-- recent audit events or supply a forged occurrence time. No caller parameters.
CREATE FUNCTION facai.prune_credential_access_audit()
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
    SELECT pg_advisory_xact_lock(hashtextextended('getrich:credential-access-audit', 0));
    DELETE FROM facai.credential_access_audit
    WHERE id < (
        SELECT id FROM facai.credential_access_audit ORDER BY id DESC OFFSET 9999 LIMIT 1
    ) OR occurred_at < now() - interval '90 days';
$fn$;
REVOKE ALL ON FUNCTION facai.prune_credential_access_audit() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.prune_credential_access_audit() TO getrich_mail_app;
