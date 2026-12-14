-- Local authenticated preview subscriptions; production auth must enforce its own workspace membership.
CREATE TABLE facai.mail_push_subscriptions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES facai.users ON DELETE CASCADE,
  endpoint_hash text NOT NULL UNIQUE,
  encrypted_subscription text NOT NULL,
  time_zone text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mail_push_owner ON facai.mail_push_subscriptions(user_id);
CREATE TABLE facai.mail_push_deliveries (
  subscription_id uuid NOT NULL REFERENCES facai.mail_push_subscriptions ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  account_id uuid NOT NULL,
  message_id uuid NOT NULL,
  lease uuid NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL,
  done boolean NOT NULL DEFAULT false,
  PRIMARY KEY (subscription_id, workspace_id, message_id),
  FOREIGN KEY (workspace_id,account_id,message_id) REFERENCES facai.mail_messages(workspace_id,account_id,id) ON DELETE CASCADE
);
CREATE INDEX mail_push_delivery_gc ON facai.mail_push_deliveries(available_at);
CREATE INDEX mail_push_recent_mail ON facai.mail_messages(workspace_id, account_id, message_at DESC)
  WHERE direction = 'inbound' AND deleted_at IS NULL;

CREATE FUNCTION facai.put_local_mail_push(subject text, device uuid, endpoint_hash text, envelope text, zone text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE owner_id uuid;
BEGIN
  SELECT id INTO STRICT owner_id FROM facai.users WHERE auth_subject = subject;
  PERFORM pg_advisory_xact_lock(hashtextextended(owner_id::text, 31607));
  IF (SELECT count(*) FROM facai.mail_push_subscriptions WHERE user_id = owner_id AND id <> device) >= 16 THEN
    RETURN false;
  END IF;
  INSERT INTO facai.mail_push_subscriptions AS s (id,user_id,endpoint_hash,encrypted_subscription,time_zone)
  VALUES (device,owner_id,endpoint_hash,envelope,zone)
  ON CONFLICT (id) DO UPDATE SET endpoint_hash=excluded.endpoint_hash,
     encrypted_subscription=excluded.encrypted_subscription,time_zone=excluded.time_zone,
     created_at=CASE WHEN s.endpoint_hash=excluded.endpoint_hash THEN s.created_at ELSE now() END
  WHERE s.user_id=owner_id;
  RETURN FOUND;
EXCEPTION WHEN unique_violation THEN RETURN false;
END
$$;
CREATE FUNCTION facai.remove_local_mail_push(subject text, device uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  DELETE FROM facai.mail_push_subscriptions s USING facai.users u
  WHERE u.auth_subject=subject AND s.user_id=u.id AND s.id=device
$$;
CREATE FUNCTION facai.read_my_local_mail_push(subject text, device uuid)
RETURNS TABLE(id uuid, encrypted_subscription text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.id, s.encrypted_subscription FROM facai.mail_push_subscriptions s
  JOIN facai.users u ON u.id=s.user_id
  WHERE u.auth_subject=subject AND s.id=device
$$;
CREATE FUNCTION facai.local_mail_push_scopes()
RETURNS TABLE(scope text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT DISTINCT p.mail_notification_scope FROM facai.mail_push_subscriptions s
  JOIN facai.account_mail_preferences p USING (user_id)
  WHERE p.browser_notifications_enabled AND p.mail_notifications_enabled
$$;
CREATE FUNCTION facai.claim_local_mail_push(app text, region text, grant_ref text, account_key text, inbox_ref text, token uuid)
RETURNS TABLE(device uuid, ws uuid, message_id uuid, attempts int, encrypted_subscription text,
  time_zone text, quiet boolean, quiet_start text, quiet_end text, thread_id uuid, sender text, subject text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH candidate AS (
    SELECT s.id AS sub_id, m.workspace_id, m.account_id, m.id AS msg_id
    FROM facai.local_tracking_account(app,region,grant_ref) a
    JOIN facai.mail_messages m USING(workspace_id,account_id)
    JOIN facai.mail_message_folders mf ON (mf.workspace_id,mf.account_id,mf.message_id)=(m.workspace_id,m.account_id,m.id)
    JOIN facai.mail_folders f ON (f.workspace_id,f.account_id,f.id)=(mf.workspace_id,mf.account_id,mf.folder_id)
    JOIN facai.account_mail_preferences p ON p.browser_notifications_enabled AND p.mail_notifications_enabled
      AND p.mail_notification_scope IN ('all',account_key)
    JOIN facai.mail_push_subscriptions s USING(user_id)
    LEFT JOIN facai.mail_push_deliveries d ON (d.subscription_id,d.workspace_id,d.message_id)=(s.id,m.workspace_id,m.id)
    WHERE m.direction='inbound' AND m.deleted_at IS NULL AND f.external_id=inbox_ref
      AND m.message_at >= greatest(date_trunc('second',s.created_at)+interval '1 second',now()-interval '30 minutes')
      AND m.message_at <= now()
      AND (d.subscription_id IS NULL OR (NOT d.done AND d.available_at <= now() AND d.attempts < 4))
    ORDER BY m.message_at, m.id, s.id LIMIT 24
  ), claimed AS (
    INSERT INTO facai.mail_push_deliveries AS d (subscription_id,workspace_id,account_id,message_id,lease,attempts,available_at)
    SELECT sub_id,workspace_id,account_id,msg_id,token,1,now()+interval '2 minutes' FROM candidate
    ON CONFLICT (subscription_id,workspace_id,message_id) DO UPDATE
      SET lease=token, attempts=d.attempts+1, available_at=excluded.available_at
      WHERE NOT d.done AND d.available_at <= now() AND d.attempts < 4
    RETURNING d.*
  )
  SELECT s.id, d.workspace_id, d.message_id, d.attempts, s.encrypted_subscription,
    s.time_zone, p.quiet_hours_enabled, p.quiet_hours_start, p.quiet_hours_end, m.thread_id,
    CASE WHEN p.mail_notification_preview THEN left(coalesce(nullif(m.sender->0->>'name',''),m.sender->0->>'email'),120) END,
    CASE WHEN p.mail_notification_preview THEN left(m.subject,160) END
  FROM claimed d JOIN facai.mail_push_subscriptions s ON s.id=d.subscription_id
  JOIN facai.account_mail_preferences p USING(user_id)
  JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.id)=(d.workspace_id,d.account_id,d.message_id)
$$;
CREATE FUNCTION facai.finish_local_mail_push(device uuid, ws uuid, message uuid, token uuid, result text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF result='gone' THEN
    -- Remove the endpoint only if the device has not been re-registered with another endpoint.
    DELETE FROM facai.mail_push_subscriptions s WHERE s.id=device AND EXISTS (
      SELECT 1 FROM facai.mail_push_deliveries d WHERE d.subscription_id=s.id
      AND d.workspace_id=ws AND d.message_id=message AND d.lease=token
      AND s.created_at <= d.available_at-interval '2 minutes'
    );
  END IF;
  UPDATE facai.mail_push_deliveries d SET done=result<>'retry', available_at=now()+interval '1 minute'
  WHERE d.subscription_id=device AND d.workspace_id=ws AND d.message_id=message AND d.lease=token;
END
$$;
CREATE FUNCTION facai.prune_local_mail_push()
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  DELETE FROM facai.mail_push_deliveries WHERE available_at < now()-interval '1 day'
$$;
REVOKE ALL ON FUNCTION facai.put_local_mail_push(text,uuid,text,text,text),facai.remove_local_mail_push(text,uuid),
  facai.read_my_local_mail_push(text,uuid),facai.local_mail_push_scopes(),
  facai.claim_local_mail_push(text,text,text,text,text,uuid),facai.finish_local_mail_push(uuid,uuid,uuid,uuid,text),
  facai.prune_local_mail_push() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.put_local_mail_push(text,uuid,text,text,text),facai.remove_local_mail_push(text,uuid),
  facai.read_my_local_mail_push(text,uuid),facai.local_mail_push_scopes(),
  facai.claim_local_mail_push(text,text,text,text,text,uuid),facai.finish_local_mail_push(uuid,uuid,uuid,uuid,text),
  facai.prune_local_mail_push() TO getrich_mail_app;
