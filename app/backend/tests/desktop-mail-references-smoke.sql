-- A synthetic archive reference resolves the selected message in the scoped mailbox.
BEGIN;
DO $permission$
BEGIN
  IF NOT has_function_privilege(
    'getrich_mail_app', 'facai.find_local_mail_message_id(text,text,text,text,text)', 'EXECUTE'
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p, LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    WHERE p.oid = 'facai.find_local_mail_message_id(text,text,text,text,text)'::regprocedure
      AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'Sent receipt lookup has incorrect execution privileges';
  END IF;
END
$permission$;
DO $fixture$
DECLARE
  app text := 'desktop-reference-smoke';
  region text := 'us';
  grant_a text := 'desktop-reference-grant';
  message_uuid uuid;
BEGIN
  PERFORM facai.upsert_local_nylas_binding(app, region, grant_a, 'fixture@example.test', 'google');
  PERFORM facai.write_local_mail_archive(
    app, region, grant_a,
    '{"id":"fixture-message","thread_id":"fixture-thread","date":1700000000,"body":"Synthetic original."}'::jsonb,
    clock_timestamp(), NULL
  );
  SELECT m.id INTO STRICT message_uuid
  FROM facai.local_tracking_account(app, region, grant_a) n
  JOIN facai.mail_messages m USING (workspace_id, account_id)
  WHERE m.external_id = 'fixture-message';
  IF facai.resolve_local_mail_message(app, region, grant_a, 'fixture-thread', message_uuid)
      IS DISTINCT FROM 'fixture-message' THEN
    RAISE EXCEPTION 'Missing durable message reference';
  END IF;
  IF facai.resolve_local_mail_message(app, region, grant_a, 'unrelated-thread', message_uuid)
      IS NOT NULL THEN
    RAISE EXCEPTION 'Durable reference resolved outside its original thread';
  END IF;
  IF facai.find_local_mail_message_id(app, region, grant_a, 'fixture-thread', 'fixture-message')
      IS DISTINCT FROM message_uuid THEN
    RAISE EXCEPTION 'Sent receipt does not map to the durable reader ID';
  END IF;
  IF facai.find_local_mail_message_id(app, region, grant_a, 'unrelated-thread', 'fixture-message') IS NOT NULL
     OR facai.find_local_mail_message_id(app, region, 'unrelated-grant', 'fixture-thread', 'fixture-message') IS NOT NULL THEN
    RAISE EXCEPTION 'Sent receipt lookup escaped its original mailbox or thread';
  END IF;
  UPDATE facai.mail_messages SET deleted_at = clock_timestamp() WHERE id = message_uuid;
  IF facai.resolve_local_mail_message(app, region, grant_a, 'fixture-thread', message_uuid)
      IS NOT NULL THEN
    RAISE EXCEPTION 'Deleted archive reference still resolves';
  END IF;
  IF facai.find_local_mail_message_id(app, region, grant_a, 'fixture-thread', 'fixture-message') IS NOT NULL THEN
    RAISE EXCEPTION 'Deleted Sent receipt still maps to a reader ID';
  END IF;
END
$fixture$;
ROLLBACK;
