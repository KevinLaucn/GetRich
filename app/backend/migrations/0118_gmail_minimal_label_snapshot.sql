-- Cached immutable Gmail messages may refresh labels without re-downloading MIME.
-- Contract: caller supplies a complete label snapshot and its provider history
-- ID, not an individual History delta or a default for an omitted label field.
-- https://developers.google.com/workspace/gmail/api/guides/sync
CREATE FUNCTION facai.gmail_apply_label_snapshot_guarded(
  ws uuid, acct uuid, lease uuid, ext_id text, history_id numeric,
  request_started_at timestamptz, label_ids text[]
)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE
  existing_msg record;
  labels text[];
  rev_before bigint;
  rev_after bigint;
  observed timestamptz;
BEGIN
  -- Preserve the lock order used by the full archive writer and guarded
  -- deletion. Hold the lease through the entire label/link transaction.
  PERFORM 1 FROM facai.gmail_mailbox_sync s
  WHERE s.workspace_id=ws AND s.account_id=acct
    AND s.sync_lease_token=lease AND s.sync_lease_until>clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale_lease'; END IF;

  IF coalesce(length(ext_id),0) NOT BETWEEN 1 AND 1024
    OR history_id IS NULL OR history_id<=0 OR history_id>18446744073709551615::numeric
    OR trunc(history_id)<>history_id
    OR request_started_at IS NULL OR request_started_at>clock_timestamp()
    OR label_ids IS NULL OR EXISTS (
      SELECT 1 FROM unnest(label_ids) l WHERE coalesce(length(l),0) NOT BETWEEN 1 AND 1024
    )
  THEN RETURN 'full_required'; END IF;
  SELECT coalesce(array_agg(DISTINCT l ORDER BY l),'{}'::text[]) INTO labels FROM unnest(label_ids) l;

  PERFORM pg_advisory_xact_lock(hashtextextended(acct::text,114));
  SELECT m.id,m.gmail_history_id,m.deleted_at,m.provider_observed_at,m.gmail_label_ids
  INTO existing_msg FROM facai.mail_messages m
  WHERE (m.workspace_id,m.account_id,m.external_id)=(ws,acct,ext_id)
  FOR UPDATE;
  IF NOT FOUND
    OR existing_msg.deleted_at IS NOT NULL
    OR existing_msg.gmail_history_id IS NULL
    OR existing_msg.gmail_history_id>history_id
    OR existing_msg.provider_observed_at IS NULL
    OR existing_msg.provider_observed_at>=request_started_at
  THEN RETURN 'full_required'; END IF;

  -- Draft bodies may change independently of labels. A SENT change may also
  -- change direction, which depends on the full message sender and aliases.
  -- Never infer these states from an abbreviated message response.
  IF 'DRAFT'=ANY(labels) OR 'DRAFT'=ANY(coalesce(existing_msg.gmail_label_ids,'{}'::text[]))
    OR ('SENT'=ANY(labels)) IS DISTINCT FROM ('SENT'=ANY(coalesce(existing_msg.gmail_label_ids,'{}'::text[])))
    OR NOT EXISTS (
      SELECT 1 FROM facai.mail_message_bodies b
      WHERE (b.workspace_id,b.account_id,b.message_id)=(ws,acct,existing_msg.id)
    )
    OR EXISTS (
      SELECT 1 FROM facai.gmail_bad_messages b
      WHERE (b.workspace_id,b.account_id,b.external_message_id)=(ws,acct,ext_id) AND b.resolved_at IS NULL
    )
  THEN RETURN 'full_required'; END IF;

  rev_before:=facai.gmail_data_revision(ws,acct);
  observed:=clock_timestamp();
  UPDATE facai.mail_messages m SET
    gmail_label_ids=labels,
    unread=('UNREAD'=ANY(labels)),
    starred=('STARRED'=ANY(labels)),
    gmail_history_id=history_id,
    provider_observed_at=greatest(m.provider_observed_at,observed),
    archive_seen_at=greatest(m.archive_seen_at,observed)
  WHERE (m.workspace_id,m.account_id,m.id)=(ws,acct,existing_msg.id)
    AND (m.gmail_label_ids,m.unread,m.starred,m.gmail_history_id,m.provider_observed_at,m.archive_seen_at) IS DISTINCT FROM
        (labels,'UNREAD'=ANY(labels),'STARRED'=ANY(labels),history_id,
         greatest(m.provider_observed_at,observed),greatest(m.archive_seen_at,observed));

  INSERT INTO facai.mail_folders AS f(workspace_id,account_id,external_id,name,attributes)
  SELECT ws,acct,label,label,CASE label
    WHEN 'INBOX' THEN ARRAY['\Inbox'] WHEN 'SENT' THEN ARRAY['\Sent']
    WHEN 'TRASH' THEN ARRAY['\Trash'] WHEN 'SPAM' THEN ARRAY['\Junk']
    WHEN 'DRAFT' THEN ARRAY['\Drafts'] WHEN 'STARRED' THEN ARRAY['\Flagged']
    WHEN 'IMPORTANT' THEN ARRAY['\Important'] ELSE '{}'::text[] END
  FROM unnest(labels) label
  ON CONFLICT(workspace_id,account_id,external_id) DO UPDATE SET attributes=excluded.attributes
    WHERE f.attributes='{}'::text[] AND excluded.attributes<>'{}'::text[];

  DELETE FROM facai.mail_message_folders l USING facai.mail_folders f
  WHERE (l.workspace_id,l.account_id,l.message_id)=(ws,acct,existing_msg.id)
    AND (f.workspace_id,f.account_id,f.id)=(l.workspace_id,l.account_id,l.folder_id)
    AND NOT (f.external_id=ANY(labels));

  INSERT INTO facai.mail_message_folders(workspace_id,account_id,message_id,folder_id)
  SELECT ws,acct,existing_msg.id,f.id FROM facai.mail_folders f
  WHERE (f.workspace_id,f.account_id)=(ws,acct) AND f.external_id=ANY(labels)
  ON CONFLICT DO NOTHING;

  rev_after:=facai.gmail_data_revision(ws,acct);
  RETURN CASE WHEN rev_after>rev_before THEN 'applied' ELSE 'unchanged' END;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_apply_label_snapshot_guarded(uuid,uuid,uuid,text,numeric,timestamptz,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_apply_label_snapshot_guarded(uuid,uuid,uuid,text,numeric,timestamptz,text[]) TO getrich_mail_sync,getrich_mail_app;
