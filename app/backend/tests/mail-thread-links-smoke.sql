\set ON_ERROR_STOP on
BEGIN;
SELECT facai.upsert_local_nylas_binding('thread-fixture','us','thread-grant-a','a@example.test','google');
SELECT facai.upsert_local_nylas_binding('thread-fixture','us','thread-grant-b','b@example.test','google');
SET LOCAL ROLE getrich_mail_app;
DO $$
DECLARE
  route_a uuid;
  route_b uuid;
  ref text;
BEGIN
  SELECT local_id INTO STRICT route_a FROM facai.index_local_nylas_threads('thread-fixture','us','thread-grant-a', ARRAY['same-provider-id']);
  SELECT local_id INTO STRICT route_b FROM facai.index_local_nylas_threads('thread-fixture','us','thread-grant-b', ARRAY['same-provider-id']);
  IF route_a = route_b THEN RAISE EXCEPTION 'Separate accounts must have separate routes'; END IF;
  IF (SELECT local_id FROM facai.index_local_nylas_threads('thread-fixture','us','thread-grant-a', ARRAY['same-provider-id'])) IS DISTINCT FROM route_a
  THEN RAISE EXCEPTION 'Repeated indexing changed UUID'; END IF;
  SELECT grant_ref INTO STRICT ref FROM facai.resolve_local_nylas_thread('thread-fixture', 'us', route_a);
  IF ref <> 'thread-grant-a' OR EXISTS (SELECT FROM facai.resolve_local_nylas_thread('other-app', 'us', route_a))
  THEN RAISE EXCEPTION 'Incorrect route scope'; END IF;
END $$;
ROLLBACK;
