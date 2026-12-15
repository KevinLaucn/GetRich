-- Per-mailbox sender defaults: Reply-To, verified Send-As aliases, and default signature flags.
ALTER TABLE facai.mail_accounts
  ADD COLUMN reply_to text NOT NULL DEFAULT ''
    CHECK (char_length(reply_to) <= 320),
  ADD COLUMN send_aliases text[] NOT NULL DEFAULT '{}'::text[]
    CHECK (cardinality(send_aliases) <= 10),
  ADD COLUMN default_new_signature boolean NOT NULL DEFAULT true,
  ADD COLUMN default_reply_signature boolean NOT NULL DEFAULT true;

CREATE FUNCTION facai.list_local_nylas_mailbox_settings_accounts(app_id text, region text)
RETURNS TABLE (
  id text,
  email text,
  provider text,
  "senderName" text,
  "signatureHtml" text,
  "replyTo" text,
  aliases text[],
  "defaultNewSignature" boolean,
  "defaultReplySignature" boolean
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT
    b.id,
    b.email,
    b.provider,
    b."senderName",
    a.signature_html,
    a.reply_to,
    a.send_aliases,
    a.default_new_signature,
    a.default_reply_signature
  FROM facai.list_local_nylas_mail_accounts(app_id, region) b
  CROSS JOIN LATERAL facai.local_tracking_account(app_id, region, b.id) scope
  JOIN facai.mail_accounts a ON a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  ORDER BY lower(b.email), b.id
$fn$;

CREATE FUNCTION facai.set_local_mailbox_sender_defaults(
  app_id text,
  region text,
  grant_ref text,
  next_reply_to text,
  next_aliases text[],
  next_new_sig boolean,
  next_reply_sig boolean
)
RETURNS TABLE (
  "replyTo" text,
  aliases text[],
  "defaultNewSignature" boolean,
  "defaultReplySignature" boolean
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_accounts a
  SET
    reply_to = next_reply_to,
    send_aliases = next_aliases,
    default_new_signature = next_new_sig,
    default_reply_signature = next_reply_sig
  FROM facai.local_tracking_account(app_id, region, grant_ref) scope
  WHERE a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  RETURNING
    a.reply_to,
    a.send_aliases,
    a.default_new_signature,
    a.default_reply_signature
$fn$;

REVOKE ALL ON FUNCTION
  facai.list_local_nylas_mailbox_settings_accounts(text, text),
  facai.set_local_mailbox_sender_defaults(text, text, text, text, text[], boolean, boolean)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  facai.list_local_nylas_mailbox_settings_accounts(text, text),
  facai.set_local_mailbox_sender_defaults(text, text, text, text, text[], boolean, boolean)
TO getrich_mail_app;
