BEGIN;
SELECT facai.upsert_local_nylas_binding('fixture-resync-app','us','fixture-resync-a','resync-a@example.test','google');
SELECT facai.upsert_local_nylas_binding('fixture-resync-app','us','fixture-resync-b','resync-b@example.test','google');
SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF NOT facai.request_local_mail_archive_repair('fixture-resync-app','us','fixture-resync-a')
    THEN RAISE EXCEPTION 'First request was not scheduled'; END IF;
  IF facai.request_local_mail_archive_repair('fixture-resync-app','us','fixture-resync-a')
    THEN RAISE EXCEPTION 'Duplicate request created a second job'; END IF;
  IF facai.status_local_mail_archive('fixture-resync-app','us','fixture-resync-a')->>'mode' <> 'repair'
    THEN RAISE EXCEPTION 'Manual action requested a full import'; END IF;
  IF coalesce(facai.status_local_mail_archive('fixture-resync-app','us','fixture-resync-b')->>'mode','') <> ''
    THEN RAISE EXCEPTION 'Another mailbox was scheduled'; END IF;
END $$;
RESET ROLE;
-- An existing page lease and cursor must survive a manual request.
UPDATE facai.mail_sync_state s SET checkpoint='{"mode":"incremental","phase":"listing","cursor":"keep-page","lease":"worker","leaseUntil":"2099-01-01T00:00:00Z","state":"running"}'::jsonb
  FROM facai.mail_accounts a WHERE a.id=s.account_id AND a.grant_id='fixture-resync-a';
SET LOCAL ROLE getrich_mail_app;
DO $$
BEGIN
  IF facai.request_local_mail_archive_repair('fixture-resync-app','us','fixture-resync-a')
    THEN RAISE EXCEPTION 'Manual request replaced an active page'; END IF;
  IF facai.status_local_mail_archive('fixture-resync-app','us','fixture-resync-a')->>'cursor' <> 'keep-page'
    THEN RAISE EXCEPTION 'Active cursor was lost'; END IF;
END $$;
RESET ROLE;
ROLLBACK;
