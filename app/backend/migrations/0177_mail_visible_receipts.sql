-- List metadata is resolved in one mailbox-scoped snapshot. Never infer the
-- tracked message from the row's date, count or logical conversation ID.
CREATE FUNCTION facai.mail_list_metadata(
  app_id text, region text, grant_ref text, refs text[]
) RETURNS TABLE (provider_ref text, members uuid[], message_id uuid, opened_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT t.external_id, CASE WHEN ct.conversation_id IS NULL THEN ARRAY[t.id] ELSE ARRAY(
    SELECT c.thread_id FROM facai.mail_conversation_threads c
    WHERE (c.workspace_id,c.account_id,c.conversation_id) =
          (ct.workspace_id,ct.account_id,ct.conversation_id) AND c.unlinked_at IS NULL
    ORDER BY c.thread_id
  ) END, CASE WHEN r.sent_at IS NOT NULL THEN m.id END, coalesce(r.last_opened_at,r.first_opened_at)
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_threads t USING (workspace_id,account_id)
  LEFT JOIN facai.mail_conversation_threads ct
    ON (ct.workspace_id,ct.account_id,ct.thread_id) = (t.workspace_id,t.account_id,t.id)
    AND ct.unlinked_at IS NULL
  -- Pick the Sent message before joining receipts. An untracked newer send
  -- must suppress the older receipt, regardless of confirmation order.
  LEFT JOIN LATERAL (
    SELECT x.id,x.external_id
    FROM facai.mail_messages x
    WHERE (x.workspace_id,x.account_id,x.thread_id) = (t.workspace_id,t.account_id,t.id)
      AND x.deleted_at IS NULL AND (
        SELECT bool_or('\sent' = ANY(f.attributes) OR f.external_id = 'SENT')
          AND NOT bool_or('\junk' = ANY(f.attributes) OR '\trash' = ANY(f.attributes)
                          OR f.external_id IN ('TRASH','SPAM'))
        FROM facai.mail_message_folders l JOIN facai.mail_folders f
          ON (f.workspace_id,f.account_id,f.id) = (l.workspace_id,l.account_id,l.folder_id)
        WHERE (l.workspace_id,l.account_id,l.message_id) = (x.workspace_id,x.account_id,x.id)
      )
    ORDER BY x.message_at DESC NULLS LAST,x.id DESC LIMIT 1
  ) m ON true
  LEFT JOIN facai.mail_read_receipts r
    ON (r.workspace_id,r.account_id,r.provider_message_id) = (t.workspace_id,t.account_id,m.external_id)
    AND r.sent_at IS NOT NULL
  WHERE cardinality(refs) BETWEEN 1 AND 50 AND t.external_id = ANY(refs)
$fn$;

-- A missing row is not proof of a pending receipt. Only confirmed sends
-- with tracking enabled can appear in either response set.
CREATE FUNCTION facai.visible_mail_receipts(
  app_id text, region text, grant_ref text, ids uuid[]
) RETURNS TABLE (message_id uuid, opened_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT m.id,coalesce(r.last_opened_at,r.first_opened_at)
  FROM facai.local_tracking_account(app_id,region,grant_ref) a
  JOIN facai.mail_messages m USING (workspace_id,account_id)
  JOIN facai.mail_read_receipts r
    ON (r.workspace_id,r.account_id,r.provider_message_id) = (m.workspace_id,m.account_id,m.external_id)
  WHERE cardinality(ids) BETWEEN 1 AND 50 AND m.id = ANY(ids)
    AND m.deleted_at IS NULL AND r.sent_at IS NOT NULL
$fn$;

REVOKE ALL ON FUNCTION facai.mail_list_metadata(text,text,text,text[]),
  facai.visible_mail_receipts(text,text,text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.mail_list_metadata(text,text,text,text[]),
  facai.visible_mail_receipts(text,text,text,uuid[]) TO getrich_mail_app;
