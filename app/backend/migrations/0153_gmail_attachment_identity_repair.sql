-- R2 refs are discardable cache metadata, not authoritative mail attachments.
-- Older desktop projections accidentally recorded byteSize/contentType as
-- size=0 and application/octet-stream. Remove only refs whose exact archived
-- part disproves that incomplete metadata, or whose part no longer exists.
-- Existing FK cascades and the 0147 trigger enqueue precise old object keys.
DELETE FROM facai.mail_asset_refs r
USING facai.mail_accounts a
WHERE (r.workspace_id,r.account_id)=(a.workspace_id,a.id)
  AND a.connector='gmail'
  AND (
    NOT EXISTS (SELECT 1 FROM facai.mail_attachments p
      WHERE (p.workspace_id,p.message_id,p.external_id)=(r.workspace_id,r.message_id,r.part_ref))
    OR (r.byte_size=0 AND r.mime_type='application/octet-stream' AND EXISTS (
      SELECT 1 FROM facai.mail_attachments p
      WHERE (p.workspace_id,p.message_id,p.external_id)=(r.workspace_id,r.message_id,r.part_ref)
        AND (p.byte_size>0 OR lower(split_part(p.mime_type,';',1))<>'application/octet-stream'
          OR (p.content_id IS NOT NULL AND p.content_id<>'' AND r.cid IS NULL))
    ))
  );

-- A full authoritative archive refresh may replace a legacy provider token
-- with a stable partId. Do not retain superseded cache pointers. Updating an
-- immutable part's actual metadata invalidates its old cache revision too.
CREATE FUNCTION facai.invalidate_changed_mail_attachment_asset() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  IF TG_OP='UPDATE' AND (OLD.external_id,OLD.mime_type,OLD.byte_size,OLD.is_inline,OLD.content_id,OLD.content_disposition)
      IS NOT DISTINCT FROM (NEW.external_id,NEW.mime_type,NEW.byte_size,NEW.is_inline,NEW.content_id,NEW.content_disposition)
  THEN RETURN NULL; END IF;
  DELETE FROM facai.mail_asset_refs r
  USING facai.mail_messages m,facai.mail_accounts a
  WHERE (r.workspace_id,r.account_id,r.message_id)=(m.workspace_id,m.account_id,m.id)
    AND (m.workspace_id,m.account_id)=(a.workspace_id,a.id) AND a.connector='gmail'
    AND (r.workspace_id,r.message_id,r.part_ref)=(OLD.workspace_id,OLD.message_id,OLD.external_id);
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION facai.invalidate_changed_mail_attachment_asset() FROM PUBLIC;
CREATE TRIGGER mail_attachment_asset_change AFTER DELETE OR UPDATE OF external_id,mime_type,byte_size,is_inline,content_id,content_disposition
ON facai.mail_attachments FOR EACH ROW EXECUTE FUNCTION facai.invalidate_changed_mail_attachment_asset();

-- A legacy retrieval token may have expired before a historical mail has had
-- its next full sync. Refresh ONLY that already archived message's attachments
-- from a complete authorized messages.get response. Never guess a mapping,
-- resurrect absent mail, update labels/body, or advance any Gmail cursor.
CREATE FUNCTION facai.gmail_refresh_message_attachment_parts_guarded(
  p_ws uuid,p_acct uuid,p_gen integer,p_app text,p_grant text,p_message text,
  p_observed timestamptz,p_history numeric,p_parts jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v_message uuid; v_observed timestamptz; v_history numeric; v_changed integer:=0; v_upserted integer:=0;
BEGIN
  IF p_observed IS NULL OR p_history IS NULL OR p_history<=0
    OR jsonb_typeof(p_parts) IS DISTINCT FROM 'array' OR jsonb_array_length(p_parts)=0
  THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_parts) v
    WHERE jsonb_typeof(v->'id') IS DISTINCT FROM 'string'
      OR length(v->>'id') NOT BETWEEN 1 AND 1024
      OR jsonb_typeof(v->'size') IS DISTINCT FROM 'number'
      OR (v->>'size')::bigint<0)
    OR (SELECT count(DISTINCT v->>'id') FROM jsonb_array_elements(p_parts) v)<>jsonb_array_length(p_parts)
  THEN RETURN false; END IF;
  PERFORM 1 FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id=a.workspace_id
  WHERE a.workspace_id=p_ws AND a.id=p_acct AND w.slug='studio'
    AND a.connector='gmail' AND a.provider_application_id=p_app AND a.provider_region='google'
    AND a.grant_id=p_grant AND a.auth_generation=p_gen AND a.auth_status='active'
    AND a.disconnected_at IS NULL AND a.owner_user_id IS NULL AND a.visibility='workspace'
  FOR NO KEY UPDATE OF a;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_acct::text,114));
  SELECT m.id,m.provider_observed_at,m.gmail_history_id INTO v_message,v_observed,v_history
  FROM facai.mail_messages m
  WHERE (m.workspace_id,m.account_id,m.external_id)=(p_ws,p_acct,p_message)
    AND m.deleted_at IS NULL AND NOT ('DRAFT'=ANY(coalesce(m.gmail_label_ids,'{}'::text[])))
  FOR UPDATE OF m;
  IF NOT FOUND OR v_observed>p_observed OR (v_history IS NOT NULL AND p_history<v_history)
  THEN RETURN false; END IF;

  DELETE FROM facai.mail_attachments a
  WHERE (a.workspace_id,a.message_id)=(p_ws,v_message)
    AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_parts) v WHERE v->>'id'=a.external_id);
  GET DIAGNOSTICS v_changed=ROW_COUNT;
  INSERT INTO facai.mail_attachments AS a
    (workspace_id,message_id,external_id,filename,mime_type,byte_size,is_inline,content_id,content_disposition)
  SELECT p_ws,v_message,v->>'id',v->>'filename',v->>'content_type',(v->>'size')::bigint,
    coalesce((v->>'is_inline')::boolean,false),v->>'content_id',v->>'content_disposition'
  FROM jsonb_array_elements(p_parts) v
  ON CONFLICT (workspace_id,message_id,external_id) DO UPDATE SET
    filename=excluded.filename,mime_type=excluded.mime_type,byte_size=excluded.byte_size,
    is_inline=excluded.is_inline,content_id=excluded.content_id,content_disposition=excluded.content_disposition
  WHERE (a.filename,a.mime_type,a.byte_size,a.is_inline,a.content_id,a.content_disposition) IS DISTINCT FROM
    (excluded.filename,excluded.mime_type,excluded.byte_size,excluded.is_inline,excluded.content_id,excluded.content_disposition);
  GET DIAGNOSTICS v_upserted=ROW_COUNT;
  RETURN v_changed+v_upserted>0;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_refresh_message_attachment_parts_guarded(uuid,uuid,integer,text,text,text,timestamptz,numeric,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_refresh_message_attachment_parts_guarded(uuid,uuid,integer,text,text,text,timestamptz,numeric,jsonb) TO getrich_mail_app,getrich_mail_sync;
