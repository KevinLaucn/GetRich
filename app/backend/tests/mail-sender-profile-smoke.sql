-- A signature/defaults update may omit aliases; NULL means "preserve", not "clear".
BEGIN;
SELECT facai.upsert_local_nylas_binding('sender-profile-fixture','us','sender-grant-a','a@example.test','google');
SELECT facai.upsert_local_nylas_binding('sender-profile-fixture','us','sender-grant-b','b@example.test','google');
SET LOCAL ROLE getrich_mail_app;
DO $test$
DECLARE
  saved record;
  fixture_aliases text[] := ARRAY['alias@example.test'];
BEGIN
  PERFORM facai.patch_local_mailbox_sender_profile('sender-profile-fixture','us','sender-grant-a',
    'reply@example.test',fixture_aliases,false,true,'Fixture sender');

  SELECT * INTO STRICT saved FROM facai.patch_local_mailbox_sender_profile(
    'sender-profile-fixture','us','sender-grant-a',NULL,NULL,true,NULL,NULL);
  IF saved.aliases IS DISTINCT FROM fixture_aliases
    OR saved."replyTo" IS DISTINCT FROM 'reply@example.test'
    OR saved."senderName" IS DISTINCT FROM 'Fixture sender'
    OR saved."defaultNewSignature" IS DISTINCT FROM true
    OR saved."defaultReplySignature" IS DISTINCT FROM true
  THEN RAISE EXCEPTION 'Updating a signature default changed omitted sender fields'; END IF;

  -- Also verify the legacy SQL signature takes the same safe patch path.
  SELECT * INTO STRICT saved FROM facai.set_local_mailbox_sender_defaults(
    'sender-profile-fixture','us','sender-grant-a',NULL,NULL,NULL,false);
  IF saved.aliases IS DISTINCT FROM fixture_aliases
    OR saved."defaultNewSignature" IS DISTINCT FROM true
    OR saved."defaultReplySignature" IS DISTINCT FROM false
  THEN RAISE EXCEPTION 'Legacy sender patch changed omitted fields'; END IF;

  SELECT * INTO STRICT saved FROM facai.patch_local_mailbox_sender_profile(
    'sender-profile-fixture','us','sender-grant-a','',ARRAY[]::text[],false,NULL,'');
  IF saved.aliases IS DISTINCT FROM ARRAY[]::text[]
    OR saved."replyTo" IS DISTINCT FROM ''
    OR saved."senderName" IS DISTINCT FROM ''
    OR saved."defaultNewSignature" IS DISTINCT FROM false
  THEN RAISE EXCEPTION 'An explicit clear was mistaken for an omitted sender field'; END IF;

  IF EXISTS (SELECT FROM facai.patch_local_mailbox_sender_profile(
      'unspecified-app','us','sender-grant-b',NULL,fixture_aliases,true,NULL,NULL))
  THEN RAISE EXCEPTION 'Sender settings escaped the configured application scope'; END IF;
  SELECT * INTO STRICT saved FROM facai.set_local_mailbox_sender_defaults(
    'sender-profile-fixture','us','sender-grant-b',NULL,NULL,NULL,NULL);
  IF saved.aliases IS DISTINCT FROM ARRAY[]::text[]
    OR saved."defaultNewSignature" IS DISTINCT FROM true
  THEN RAISE EXCEPTION 'Sender settings changed a second account'; END IF;
END
$test$;
ROLLBACK;
