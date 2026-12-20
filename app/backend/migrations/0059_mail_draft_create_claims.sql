-- A transport timeout is not proof that Nylas did not create the draft.
-- Retain only the correlation key: draft content remains in Nylas and IndexedDB.
CREATE TABLE facai.mail_draft_create_claims (
  mailbox_scope text NOT NULL,
  local_id uuid NOT NULL,
  PRIMARY KEY (mailbox_scope, local_id)
);

REVOKE ALL ON facai.mail_draft_create_claims FROM PUBLIC;
GRANT SELECT, INSERT ON facai.mail_draft_create_claims TO getrich_mail_app;
