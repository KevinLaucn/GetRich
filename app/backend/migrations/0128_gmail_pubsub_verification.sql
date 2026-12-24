-- Signed Push delivery evidence is bound to the configuration used to
-- authenticate the request and to the existing mailbox authorization epoch.
ALTER TABLE facai.gmail_pubsub_notifications
  ADD COLUMN verified_config_fingerprint text
    CHECK (verified_config_fingerprint IS NULL OR verified_config_fingerprint ~ '^[a-f0-9]{64}$');

CREATE FUNCTION facai.gmail_enqueue_pubsub_notification_verified(
  target_email text, target_history_id numeric(20,0), target_message_id text,
  target_publish_time timestamptz, expected_client_id text, config_fingerprint text
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE result text;
BEGIN
  IF config_fingerprint IS NULL OR config_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid push configuration fingerprint';
  END IF;
  result := facai.gmail_enqueue_pubsub_notification_scoped(
    target_email, target_history_id, target_message_id, target_publish_time, expected_client_id
  );
  IF result = 'inserted' THEN
    UPDATE facai.gmail_pubsub_notifications
      SET verified_config_fingerprint = config_fingerprint
      WHERE email_address = lower(btrim(target_email)) AND message_id = target_message_id;
  END IF;
  RETURN result;
END
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_enqueue_pubsub_notification_verified(text,numeric,text,timestamptz,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_enqueue_pubsub_notification_verified(text,numeric,text,timestamptz,text,text) TO getrich_mail_webhook;

CREATE INDEX gmail_pubsub_verified_config_idx
  ON facai.gmail_pubsub_notifications(workspace_id, account_id, auth_generation, verified_config_fingerprint, received_at DESC)
  WHERE verified_config_fingerprint IS NOT NULL;

-- The app role can read evidence through the same workspace and identity
-- boundary as gmail_list_accounts; it does not need raw mail_accounts access.
CREATE FUNCTION facai.gmail_has_verified_pubsub_delivery(
  ws uuid, acct uuid, config_fingerprint text, not_before timestamptz
)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM facai.gmail_pubsub_notifications n
    JOIN facai.mail_accounts a ON a.workspace_id=n.workspace_id AND a.id=n.account_id
    JOIN facai.workspaces w ON w.id=a.workspace_id
    WHERE n.workspace_id=ws AND n.account_id=acct AND w.slug='studio'
      AND n.auth_generation=a.auth_generation
      AND a.connector='gmail' AND a.auth_status='active' AND a.disconnected_at IS NULL
      AND a.owner_user_id IS NULL AND a.visibility='workspace'
      AND n.verified_config_fingerprint=config_fingerprint AND n.received_at >= not_before
  )
$fn$;
REVOKE ALL ON FUNCTION facai.gmail_has_verified_pubsub_delivery(uuid,uuid,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.gmail_has_verified_pubsub_delivery(uuid,uuid,text,timestamptz) TO getrich_mail_app;
