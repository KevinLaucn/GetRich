-- CRM projections are read by getrich_mail_app, which intentionally cannot
-- read raw mail tables. Keep the mailbox boundary identical to Gmail reads:
-- active, workspace-visible Gmail accounts in the studio workspace only.
-- The caller must also own the CRM record and supplied addresses must be
-- associated with that record. The helper itself is not exposed to app roles.
CREATE FUNCTION facai.crm_owned_mail_addresses(
  p_workspace uuid, p_subject text, p_kind text, p_record uuid,
  p_include_siblings boolean
) RETURNS SETOF text
LANGUAGE sql STABLE SET search_path = pg_catalog
AS $fn$
  WITH owned_company AS (
    SELECT id, primary_contact
    FROM facai.customers
    WHERE workspace_id = p_workspace AND account_subject = p_subject
      AND kind = 'company' AND p_kind = 'company' AND id = p_record
  ), owned_contact AS (
    SELECT id, customer_id, primary_contact
    FROM facai.contacts
    WHERE workspace_id = p_workspace AND account_subject = p_subject
      AND p_kind = 'contact' AND id = p_record
  ), related_contacts AS (
    SELECT id, primary_contact FROM owned_contact
    UNION
    SELECT c.id, c.primary_contact FROM facai.contacts c
    WHERE c.workspace_id = p_workspace AND c.account_subject = p_subject
      AND (c.customer_id IN (SELECT id FROM owned_company)
        OR (p_include_siblings AND c.customer_id IN (SELECT customer_id FROM owned_contact)))
  ), addresses AS (
    SELECT primary_contact AS address FROM owned_company
    UNION ALL SELECT primary_contact FROM related_contacts
    UNION ALL
    SELECT i.external_value FROM facai.contact_identities i
    JOIN related_contacts c ON c.id = i.contact_id
    WHERE i.workspace_id = p_workspace AND i.channel = 'email'
  )
  SELECT DISTINCT lower(btrim(address)) FROM addresses
  WHERE address LIKE '%@%' AND btrim(address) NOT LIKE '@%'
$fn$;
REVOKE ALL ON FUNCTION facai.crm_owned_mail_addresses(uuid,text,text,uuid,boolean) FROM PUBLIC;

-- Reuse a single matching-thread projection for the count and keyset page.
-- This internal function returns IDs only to the definer functions below.
CREATE FUNCTION facai.crm_matching_mail_threads(
  p_workspace uuid, p_subject text, p_kind text, p_record uuid,
  p_emails text[], p_account text, p_search text
) RETURNS TABLE (workspace_id uuid, account_id uuid, account_ext_id text,
                 id uuid, external_id text, subject text, last_activity_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog
AS $fn$
  SELECT t.workspace_id, t.account_id, a.grant_id, t.id, t.external_id, t.subject, t.last_activity_at
  FROM facai.mail_threads t
  JOIN facai.mail_accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
  JOIN facai.workspaces w ON w.id = t.workspace_id
  WHERE t.workspace_id = p_workspace AND w.slug = 'studio'
    AND a.connector = 'gmail' AND a.disconnected_at IS NULL
    AND a.visibility = 'workspace' AND a.owner_user_id IS NULL
    AND (p_account IS NULL OR a.grant_id = p_account)
    AND EXISTS (
      SELECT 1 FROM facai.mail_messages m
      JOIN facai.mail_message_participants p
        ON p.workspace_id = m.workspace_id AND p.account_id = m.account_id AND p.message_id = m.id
      WHERE m.workspace_id = t.workspace_id AND m.account_id = t.account_id
        AND m.thread_id = t.id AND m.deleted_at IS NULL
        AND p.normalized_address = ANY(p_emails)
        AND p.normalized_address IN (
          SELECT facai.crm_owned_mail_addresses(p_workspace,p_subject,p_kind,p_record,false)
        )
        AND (p_search IS NULL OR lower(coalesce(t.subject,'')) LIKE p_search
          OR lower(coalesce(m.snippet,'')) LIKE p_search)
    )
$fn$;
REVOKE ALL ON FUNCTION facai.crm_matching_mail_threads(uuid,text,text,uuid,text[],text,text) FROM PUBLIC;

CREATE FUNCTION facai.crm_related_mail_count(
  p_workspace uuid, p_subject text, p_kind text, p_record uuid,
  p_emails text[], p_account text, p_search text
) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT count(*) FROM facai.crm_matching_mail_threads(
      p_workspace,p_subject,p_kind,p_record,p_emails,p_account,p_search)
$fn$;
REVOKE ALL ON FUNCTION facai.crm_related_mail_count(uuid,text,text,uuid,text[],text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.crm_related_mail_count(uuid,text,text,uuid,text[],text,text) TO getrich_mail_app;

CREATE FUNCTION facai.crm_related_mail_page(
  p_workspace uuid, p_subject text, p_kind text, p_record uuid,
  p_emails text[], p_account text, p_search text,
  p_cursor_at timestamptz, p_cursor_id uuid, p_limit bigint
) RETURNS TABLE (id uuid, account_ext_id text, external_id text, subject text,
                 last_activity_at timestamptz, snippet text, unread boolean,
                 starred boolean, has_attachments boolean, message_count integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  WITH page_threads AS (
    SELECT t.* FROM facai.crm_matching_mail_threads(
      p_workspace,p_subject,p_kind,p_record,p_emails,p_account,p_search) t
    WHERE p_cursor_at IS NULL OR t.last_activity_at < p_cursor_at
          OR (p_cursor_id IS NOT NULL AND t.last_activity_at = p_cursor_at AND t.id < p_cursor_id)
    ORDER BY t.last_activity_at DESC NULLS LAST, t.id DESC
    LIMIT least(greatest(coalesce(p_limit,51),1),51)
  )
  SELECT pt.id, pt.account_ext_id, pt.external_id, pt.subject, pt.last_activity_at,
         coalesce(agg.snippet,''), coalesce(agg.unread,false), coalesce(agg.starred,false),
         coalesce(agg.has_attachments,false), coalesce(agg.message_count,0)
  FROM page_threads pt
  LEFT JOIN LATERAL (
    SELECT max(m.snippet) AS snippet, bool_or(m.unread) AS unread, bool_or(m.starred) AS starred,
           bool_or(EXISTS(SELECT 1 FROM facai.mail_attachments att
                           WHERE att.workspace_id = m.workspace_id AND att.message_id = m.id)) AS has_attachments,
           count(m.id)::int AS message_count
    FROM facai.mail_messages m
    WHERE m.workspace_id = pt.workspace_id AND m.account_id = pt.account_id
      AND m.thread_id = pt.id AND m.deleted_at IS NULL
  ) agg ON true
  ORDER BY pt.last_activity_at DESC NULLS LAST, pt.id DESC
$fn$;
REVOKE ALL ON FUNCTION facai.crm_related_mail_page(uuid,text,text,uuid,text[],text,text,timestamptz,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.crm_related_mail_page(uuid,text,text,uuid,text[],text,text,timestamptz,uuid,bigint) TO getrich_mail_app;

CREATE FUNCTION facai.crm_related_mail_attachments(
  p_workspace uuid, p_subject text, p_kind text, p_record uuid,
  p_emails text[], p_include_siblings boolean
) RETURNS TABLE (att_id text, filename text, mime_type text, byte_size bigint,
                 msg_id text, thread_id text, account_id text, message_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  SELECT DISTINCT ON (acc.id, m.id, a.external_id)
         a.external_id, coalesce(a.filename,'attachment'),
         coalesce(a.mime_type,'application/octet-stream'), a.byte_size,
         m.external_id, t.external_id, acc.grant_id,
         coalesce(m.message_at,t.last_activity_at,'epoch'::timestamptz)
  FROM facai.mail_attachments a
  JOIN facai.mail_messages m ON m.workspace_id = a.workspace_id AND m.id = a.message_id
  JOIN facai.mail_threads t ON t.workspace_id = m.workspace_id AND t.account_id = m.account_id AND t.id = m.thread_id
  JOIN facai.mail_accounts acc ON acc.workspace_id = m.workspace_id AND acc.id = m.account_id
  JOIN facai.workspaces w ON w.id = m.workspace_id
  JOIN facai.mail_message_participants p
    ON p.workspace_id = m.workspace_id AND p.account_id = m.account_id AND p.message_id = m.id
  WHERE m.workspace_id = p_workspace AND w.slug = 'studio'
    AND acc.connector = 'gmail' AND acc.disconnected_at IS NULL
    AND acc.visibility = 'workspace' AND acc.owner_user_id IS NULL
    AND m.deleted_at IS NULL AND NOT coalesce(a.is_inline,false)
    AND p.normalized_address = ANY(p_emails)
    AND p.normalized_address IN (
      SELECT facai.crm_owned_mail_addresses(p_workspace,p_subject,p_kind,p_record,p_include_siblings)
    )
  ORDER BY acc.id, m.id, a.external_id, m.message_at DESC
$fn$;
REVOKE ALL ON FUNCTION facai.crm_related_mail_attachments(uuid,text,text,uuid,text[],boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.crm_related_mail_attachments(uuid,text,text,uuid,text[],boolean) TO getrich_mail_app;
