DROP FUNCTION facai.read_my_local_mail_push(text,uuid);
CREATE FUNCTION facai.read_my_local_mail_push(subject text, device uuid)
RETURNS TABLE(id uuid, encrypted_subscription text, time_zone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.id, s.encrypted_subscription, s.time_zone FROM facai.mail_push_subscriptions s
  JOIN facai.users u ON u.id=s.user_id
  WHERE u.auth_subject=subject AND s.id=device
$$;
REVOKE ALL ON FUNCTION facai.read_my_local_mail_push(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_my_local_mail_push(text,uuid) TO getrich_mail_app;
