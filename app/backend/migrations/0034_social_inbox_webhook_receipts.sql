-- Store delivery receipts, never private message payloads.
CREATE TABLE facai.social_inbox_webhook_receipts (
    hook_generation uuid NOT NULL,
    event_id text NOT NULL,
    account_id text,
    received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (hook_generation, event_id),
    CONSTRAINT social_inbox_receipt_scope CHECK (account_id IS NULL OR length(account_id) > 0)
);
CREATE INDEX social_inbox_webhook_receipts_account
    ON facai.social_inbox_webhook_receipts (hook_generation, account_id, received_at DESC);
REVOKE ALL ON facai.social_inbox_webhook_receipts FROM PUBLIC;
GRANT SELECT, INSERT ON facai.social_inbox_webhook_receipts TO getrich_mail_app;
