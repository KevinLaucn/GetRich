-- Linking two correspondents does not enroll them in the customer directory.
ALTER TABLE facai.contacts
  ADD COLUMN is_channel_profile boolean NOT NULL DEFAULT false;

-- Keep the app role off raw mail tables. Search and link validation use the
-- same projection, limited to visible peers of active shared Gmail accounts.
CREATE FUNCTION facai.crm_mail_participants(
  p_workspace uuid, p_term text, p_after text, p_limit bigint, p_emails text[]
) RETURNS TABLE(email text, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  WITH accounts AS MATERIALIZED (
    SELECT a.workspace_id, a.id AS account_id, array_prepend(a.address, a.send_aliases) AS senders
    FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id = a.workspace_id
    WHERE a.workspace_id = p_workspace AND w.slug = 'studio'
      AND a.connector = 'gmail' AND a.disconnected_at IS NULL
      AND a.visibility = 'workspace' AND a.owner_user_id IS NULL
  ), own_addresses AS MATERIALIZED (
    SELECT lower(btrim(sender)) AS address
    FROM accounts a CROSS JOIN LATERAL unnest(a.senders) AS item(sender)
  )
  SELECT p.normalized_address, max(nullif(left(btrim(p.display_name), 256), ''))
  FROM accounts a
  JOIN facai.mail_message_participants p USING(workspace_id, account_id)
  JOIN facai.mail_messages m
    ON (m.workspace_id,m.account_id,m.id) = (p.workspace_id,p.account_id,p.message_id)
  WHERE m.deleted_at IS NULL AND p.address_type IN ('from','to','cc')
    AND p.normalized_address > p_after
    AND octet_length(p.normalized_address) <= 254
    AND p.normalized_address ~ '^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+$'
    AND NOT EXISTS (SELECT 1 FROM own_addresses own WHERE own.address = p.normalized_address)
    AND (p_emails IS NULL OR p.normalized_address = ANY(p_emails))
    AND (p_term = '' OR strpos(p.normalized_address, lower(p_term)) > 0
         OR strpos(lower(p.display_name), lower(p_term)) > 0)
  GROUP BY p.normalized_address
  ORDER BY p.normalized_address
  LIMIT least(greatest(coalesce(p_limit, 51), 1), 51)
$fn$;
REVOKE ALL ON FUNCTION facai.crm_mail_participants(uuid,text,text,bigint,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.crm_mail_participants(uuid,text,text,bigint,text[]) TO getrich_mail_app;
