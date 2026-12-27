-- New writes use short, scope-bound R2 IDs. Retire old disposable cache
-- pointers; preserve full ownership on cache rows so FK
-- cascades can enqueue the exact old key without parsing its directory layout.
CREATE FUNCTION facai.mail_r2_short_account(p_account uuid) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $fn$
 SELECT translate(encode(substring(sha256(uuid_send(p_account)) FROM 1 FOR 6),'base64'),'+/','-_');
$fn$;

CREATE FUNCTION facai.mail_r2_short_object(p_ws uuid,p_account uuid,p_asset uuid,p_generation uuid) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $fn$
 SELECT translate(encode(substring(sha256(uuid_send(p_ws)||uuid_send(p_account)||uuid_send(p_asset)||uuid_send(p_generation)) FROM 1 FOR 12),'base64'),'+/','-_');
$fn$;

CREATE FUNCTION facai.is_mail_r2_short_owned_key(
  p_ws uuid, p_account uuid, p_asset uuid, p_generation uuid, p_key text
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
 SELECT COALESCE(p_key IN (
   format('mail/att/%s/%s',facai.mail_r2_short_account(p_account),facai.mail_r2_short_object(p_ws,p_account,p_asset,p_generation)),
   format('mail/cid/%s/%s',facai.mail_r2_short_account(p_account),facai.mail_r2_short_object(p_ws,p_account,p_asset,p_generation)),
   format('mail/th/%s/%s.webp',facai.mail_r2_short_account(p_account),facai.mail_r2_short_object(p_ws,p_account,p_asset,p_generation))
 ) AND p_ws IS NOT NULL AND p_account IS NOT NULL AND p_asset IS NOT NULL AND p_generation IS NOT NULL,false);
$fn$;

-- Legacy ownership remains accepted by the deletion queue only.
CREATE OR REPLACE FUNCTION facai.is_mail_r2_owned_key(
  p_ws uuid, p_account uuid, p_asset uuid, p_generation uuid, p_key text
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
 SELECT facai.is_mail_r2_short_owned_key(p_ws,p_account,p_asset,p_generation,p_key)
 OR COALESCE(p_key IN (
   format('mail/att/%s/%s/%s/%s',p_ws,p_account,p_asset,p_generation),
   format('mail/cid/%s/%s/%s/%s',p_ws,p_account,p_asset,p_generation),
   format('mail/th/%s/%s/%s/%s/s320-v1.webp',p_ws,p_account,p_asset,p_generation)
 ) AND p_ws IS NOT NULL AND p_account IS NOT NULL AND p_asset IS NOT NULL AND p_generation IS NOT NULL,false);
$fn$;

ALTER TABLE facai.mail_asset_cache ADD COLUMN owner_workspace_id uuid, ADD COLUMN owner_account_id uuid;
UPDATE facai.mail_asset_cache c
SET owner_workspace_id=r.workspace_id, owner_account_id=r.account_id
FROM facai.mail_asset_refs r WHERE r.asset_id=c.asset_id;
ALTER TABLE facai.mail_asset_cache ALTER COLUMN owner_workspace_id SET NOT NULL, ALTER COLUMN owner_account_id SET NOT NULL;

CREATE FUNCTION facai.mail_r2_set_cache_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
 SELECT r.workspace_id,r.account_id INTO STRICT NEW.owner_workspace_id,NEW.owner_account_id
 FROM facai.mail_asset_refs r WHERE r.asset_id=NEW.asset_id;
 RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION facai.mail_r2_set_cache_owner() FROM PUBLIC;
CREATE TRIGGER mail_r2_cache_owner BEFORE INSERT OR UPDATE OF asset_id,owner_workspace_id,owner_account_id
ON facai.mail_asset_cache FOR EACH ROW EXECUTE FUNCTION facai.mail_r2_set_cache_owner();

CREATE OR REPLACE FUNCTION facai.queue_replaced_mail_r2_object() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
 IF TG_OP = 'UPDATE' AND NEW.object_key = OLD.object_key THEN RETURN NEW; END IF;
 PERFORM facai.enqueue_mail_r2_delete(OLD.owner_workspace_id,OLD.owner_account_id,OLD.asset_id,OLD.generation,OLD.object_key,'pointer_released');
 RETURN OLD;
END
$fn$;

-- The short key is a digest, not a globally unique UUID. Reject a collision
-- before touching R2. Recheck after acquiring the unique upload reservation:
-- a competing writer may have published its pointer and removed its queue row
-- while our INSERT was waiting on that row.
CREATE OR REPLACE FUNCTION facai.reserve_mail_r2_upload(
  p_ws uuid,p_account_id uuid,p_asset_id uuid,p_generation uuid,p_object_key text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE v_inserted integer;
BEGIN
  IF NOT facai.is_mail_r2_short_owned_key(p_ws,p_account_id,p_asset_id,p_generation,p_object_key) OR NOT EXISTS (
    SELECT 1 FROM facai.mail_asset_refs r WHERE r.workspace_id=p_ws AND r.account_id=p_account_id AND r.asset_id=p_asset_id
  ) THEN RETURN false; END IF;
  INSERT INTO facai.mail_r2_delete_queue(workspace_id,account_id,asset_id,generation,object_key,reason,next_retry_at)
  VALUES(p_ws,p_account_id,p_asset_id,p_generation,p_object_key,'pending_upload',clock_timestamp()+interval '15 minutes')
  ON CONFLICT(object_key) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM facai.mail_asset_cache c WHERE c.object_key=p_object_key) THEN
    DELETE FROM facai.mail_r2_delete_queue q WHERE q.object_key=p_object_key AND q.reason='pending_upload';
    RETURN false;
  END IF;
  RETURN true;
END
$fn$;

-- Only cached copies are retired. Keep mail_asset_refs, message bodies,
-- drafts, attachment metadata and provider originals intact. The trigger
-- records validated exact old object keys for background physical deletion.
DELETE FROM facai.mail_asset_cache c
WHERE NOT facai.is_mail_r2_short_owned_key(c.owner_workspace_id,c.owner_account_id,c.asset_id,c.generation,c.object_key);

-- Do not publish an old in-flight write. Preserve the original grace window
-- to avoid deleting its object before an interrupted upload finishes.
UPDATE facai.mail_r2_delete_queue q SET reason='retired_format'
WHERE q.reason='pending_upload'
  AND NOT facai.is_mail_r2_short_owned_key(q.workspace_id,q.account_id,q.asset_id,q.generation,q.object_key);
