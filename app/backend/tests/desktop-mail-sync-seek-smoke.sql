-- A deep cursor must seek directly even inside a single timestamp group.
-- Run as the app role after seeding a mailbox in this rollback-only fixture.
BEGIN;
DO $fixture$
DECLARE
  app CONSTANT text := 'desktop-seek-fixture';
  grant_a CONSTANT text := 'gmail:desktop-seek@example.test';
  stamp CONSTANT timestamptz := '2026-01-01 00:00:00Z';
  ws uuid;
  acct uuid;
  thread uuid;
  ids uuid[];
  delta boolean;
  watermark timestamptz;
  skipped integer;
  cursor_time timestamptz;
  cursor_key uuid;
  batch jsonb;
  actual uuid[];
  expected uuid[];
  plan jsonb;
  blocks integer;
  first_blocks integer;
BEGIN
  SELECT workspace_id,account_id INTO STRICT ws,acct
  FROM facai.gmail_upsert_account_with_sub(app,grant_a,'desktop-seek@example.test','desktop-seek-sub',NULL);
  INSERT INTO facai.mail_threads(workspace_id,account_id,external_id,last_activity_at)
    VALUES(ws,acct,'seek-thread',stamp) RETURNING id INTO thread;
  INSERT INTO facai.mail_messages(workspace_id,account_id,thread_id,external_id,message_at)
    SELECT ws,acct,thread,'seek-' || n,stamp FROM generate_series(1,2050) n;
  -- Related changes can share one desktop revision, so exercise both tie breakers.
  UPDATE facai.mail_messages SET desktop_changed_at=stamp
    WHERE workspace_id=ws AND account_id=acct;
  ANALYZE facai.mail_messages;
  SELECT array_agg(id ORDER BY id) INTO ids FROM facai.mail_messages
    WHERE workspace_id=ws AND account_id=acct;

  SET LOCAL ROLE getrich_mail_app;
  IF facai.list_desktop_mail_sync_batch('other-app','google',grant_a,NULL,NULL,stamp,ids[50],25)
      IS NOT NULL THEN RAISE EXCEPTION 'Desktop cursor crossed account scope'; END IF;

  FOREACH delta IN ARRAY ARRAY[false,true] LOOP
    watermark := CASE WHEN delta THEN stamp END;
    FOREACH skipped IN ARRAY ARRAY[0,2000,2025] LOOP
      cursor_time := CASE WHEN skipped > 0 THEN stamp END;
      cursor_key := CASE WHEN skipped = 0 THEN NULL WHEN delta THEN ids[skipped]
                         ELSE ids[2051-skipped] END;
      batch := facai.list_desktop_mail_sync_batch(app,'google',grant_a,NULL,watermark,cursor_time,cursor_key,25);
      SELECT array_agg((item->>'messageId')::uuid ORDER BY ord) INTO actual
        FROM jsonb_array_elements(batch->'items') WITH ORDINALITY AS page(item,ord);
      SELECT array_agg(ids[CASE WHEN delta THEN n ELSE 2051-n END] ORDER BY n) INTO expected
        FROM generate_series(skipped+1,skipped+25) n;
      IF actual IS DISTINCT FROM expected
         OR (batch->>'hasMore')::boolean IS DISTINCT FROM (skipped<2025)
         OR (batch->>'nextCursorTs')::timestamptz IS DISTINCT FROM (CASE WHEN skipped<2025 THEN stamp END)
         OR (batch->>'nextCursorId')::uuid IS DISTINCT FROM (CASE WHEN skipped<2025 THEN expected[25] END)
      THEN RAISE EXCEPTION 'Incorrect desktop page (delta=%, skipped=%)',delta,skipped; END IF;

      -- Measure logical reads after warming the same call. Unlike elapsed time,
      -- these include cached index and heap probes regardless of machine speed.
      EXECUTE 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
        SELECT facai.list_desktop_mail_sync_batch($1,''google'',$2,NULL,$3,$4,$5,25)'
        INTO plan USING app,grant_a,watermark,cursor_time,cursor_key;
      blocks := (plan#>>'{0,Plan,Shared Hit Blocks}')::integer
              + (plan#>>'{0,Plan,Shared Read Blocks}')::integer;
      IF skipped=0 THEN first_blocks := blocks; END IF;
      IF blocks IS NULL OR blocks=0 OR blocks > first_blocks + 128 THEN
        RAISE EXCEPTION 'Desktop sync read prior pages (delta=%, skipped=%, blocks=%, first=%)',
                        delta,skipped,blocks,first_blocks;
      END IF;
    END LOOP;
  END LOOP;
  RESET ROLE;
END
$fixture$;
ROLLBACK;
