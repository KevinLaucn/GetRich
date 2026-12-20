-- Only update fields supplied by the account settings request. Empty strings
-- and arrays explicitly clear values; false explicitly disables a signature.
CREATE FUNCTION facai.patch_local_mailbox_sender_profile(
  app_id text,
  region text,
  grant_ref text,
  next_reply_to text,
  next_aliases text[],
  next_new_sig boolean,
  next_reply_sig boolean,
  next_display_name text
)
RETURNS TABLE (
  "replyTo" text,
  aliases text[],
  "defaultNewSignature" boolean,
  "defaultReplySignature" boolean,
  "senderName" text
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  UPDATE facai.mail_accounts a
  SET
    sender_display_name = coalesce(next_display_name, a.sender_display_name),
    reply_to = coalesce(next_reply_to, a.reply_to),
    send_aliases = coalesce(next_aliases, a.send_aliases),
    default_new_signature = coalesce(next_new_sig, a.default_new_signature),
    default_reply_signature = coalesce(next_reply_sig, a.default_reply_signature)
  FROM facai.local_tracking_account(app_id, region, grant_ref) scope
  WHERE a.workspace_id = scope.workspace_id AND a.id = scope.account_id
  RETURNING
    a.reply_to,
    a.send_aliases,
    a.default_new_signature,
    a.default_reply_signature,
    a.sender_display_name
$fn$;

REVOKE ALL ON FUNCTION facai.patch_local_mailbox_sender_profile(text,text,text,text,text[],boolean,boolean,text)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.patch_local_mailbox_sender_profile(text,text,text,text,text[],boolean,boolean,text)
TO getrich_mail_app;

-- Keep the pre-existing signature and role grants for older callers.
CREATE OR REPLACE FUNCTION facai.set_local_mailbox_sender_defaults(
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
  SELECT profile."replyTo", profile.aliases, profile."defaultNewSignature", profile."defaultReplySignature"
  FROM facai.patch_local_mailbox_sender_profile(
    app_id, region, grant_ref, next_reply_to, next_aliases, next_new_sig, next_reply_sig, NULL
  ) profile
$fn$;
