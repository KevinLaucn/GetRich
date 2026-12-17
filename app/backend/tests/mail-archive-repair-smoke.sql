-- Synthetic bindings only. All fixture writes and simulated losses roll back.
BEGIN;
SELECT facai.upsert_local_nylas_binding('fixture-mail-repair-app','us','fixture-mail-repair-a','a@repair.example.test','google');
SELECT facai.upsert_local_nylas_binding('fixture-mail-repair-app','us','fixture-mail-repair-b','b@repair.example.test','google');
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
  '{"id":"same-id","thread_id":"thread","subject":"Same subject","body":""}', now());
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-b',
  '{"id":"same-id","thread_id":"thread","subject":"Same subject","body":"other mailbox body"}', now());
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
  '{"id":"metadata-only","thread_id":"thread","subject":"Same subject"}', now());
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
  '{"id":"locally-deleted","thread_id":"thread","body":"old body"}', now());
UPDATE facai.mail_messages m SET deleted_at=now()
  FROM facai.mail_accounts a WHERE a.provider_application_id='fixture-mail-repair-app'
  AND a.grant_id='fixture-mail-repair-a' AND m.account_id=a.id AND m.external_id='locally-deleted';
SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF (SELECT array_agg(ref ORDER BY ref) FROM facai.local_mail_archive_message_refs(
    'fixture-mail-repair-app','us','fixture-mail-repair-a',ARRAY['same-id','metadata-only','locally-deleted','missing']) ref)
    IS DISTINCT FROM ARRAY['same-id'] THEN RAISE EXCEPTION 'Archive completeness check is incorrect'; END IF;
  IF EXISTS (SELECT FROM facai.local_mail_archive_message_refs('fixture-mail-repair-app','eu','fixture-mail-repair-a',ARRAY['same-id']))
    OR EXISTS (SELECT FROM facai.local_mail_archive_message_refs('wrong-app','us','fixture-mail-repair-a',ARRAY['same-id']))
  THEN RAISE EXCEPTION 'Archive match escaped application or region scope'; END IF;
END $$;
RESET ROLE;
-- Lose only A's body; B has the identical upstream ID and must not hide the gap.
DELETE FROM facai.mail_message_bodies b USING facai.mail_messages m, facai.mail_accounts a
  WHERE a.provider_application_id='fixture-mail-repair-app' AND a.grant_id='fixture-mail-repair-a'
  AND m.account_id=a.id AND m.external_id='same-id' AND b.message_id=m.id;
SET LOCAL ROLE getrich_mail_sync;
DO $$
BEGIN
  IF EXISTS (SELECT FROM facai.local_mail_archive_message_refs('fixture-mail-repair-app','us','fixture-mail-repair-a',ARRAY['same-id']))
    THEN RAISE EXCEPTION 'Other mailbox masked a missing body'; END IF;
END $$;
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
  '{"id":"same-id","thread_id":"thread","subject":"Same subject","body":"repaired"}', now());
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
  '{"id":"same-id","thread_id":"thread","subject":"Same subject","body":"repaired"}', now());
RESET ROLE;
-- Lose the entire row, then replay its repair twice.
DELETE FROM facai.mail_messages m USING facai.mail_accounts a
  WHERE a.provider_application_id='fixture-mail-repair-app' AND a.grant_id='fixture-mail-repair-a'
  AND m.account_id=a.id AND m.external_id='same-id';
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
  '{"id":"same-id","thread_id":"thread","subject":"Same subject","body":"repaired again"}', now());
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
  '{"id":"same-id","thread_id":"thread","subject":"Same subject","body":"repaired again"}', now());
DO $$
BEGIN
  IF (SELECT count(*) FROM facai.mail_messages m JOIN facai.mail_accounts a ON a.id=m.account_id
      WHERE a.provider_application_id='fixture-mail-repair-app' AND m.external_id='same-id') <> 2
    THEN RAISE EXCEPTION 'Repair duplicated or merged mailboxes'; END IF;
  IF facai.read_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-b','thread','same-id')->>'body' <> 'other mailbox body'
    THEN RAISE EXCEPTION 'Repair changed another mailbox'; END IF;
  IF facai.read_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a','thread','same-id')->>'body' <> 'repaired again'
    THEN RAISE EXCEPTION 'Missing body was not repaired'; END IF;
END $$;
-- A received sibling with a similar From must not inherit the sent marker.
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
 '{"id":"fixture-sent","thread_id":"fixture-mixed","from":[{"email":"a@repair.example.test"}],"body":"sent body","folders":["SENT","INBOX"]}', now());
SELECT facai.write_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
 '{"id":"fixture-incoming","thread_id":"fixture-mixed","from":[{"email":"a@repair.example.test"}],"body":"incoming body","folders":["INBOX"]}', now());
SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF facai.read_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
    'fixture-mixed','fixture-sent')->'sent' IS DISTINCT FROM 'true'::jsonb
  OR facai.read_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-a',
    'fixture-mixed','fixture-incoming')->'sent' IS DISTINCT FROM 'false'::jsonb
  OR facai.read_local_mail_archive('fixture-mail-repair-app','us','fixture-mail-repair-b',
    'fixture-mixed','fixture-sent') IS NOT NULL THEN
    RAISE EXCEPTION 'Sent membership is message-specific and mailbox-scoped';
  END IF;
END $$;
RESET ROLE;
ROLLBACK;
