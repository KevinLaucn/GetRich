-- Both contact pages and the inbox must navigate by the same logical UUID.
-- A not-yet-linked address needs proof of participation in the selected thread.
CREATE FUNCTION facai.crm_logical_mail_page(
  p_workspace uuid, p_subject text, p_kind text, p_record uuid,
  p_emails text[], p_account text, p_search text,
  p_cursor_at timestamptz, p_cursor_id uuid, p_limit bigint
) RETURNS TABLE (
  id uuid, account_ext_id text, conversation_id uuid, custom_subject text,
  subject text, last_activity_at timestamptz, snippet text, unread boolean,
  starred boolean, has_attachments boolean, message_count integer,
  provider_thread_count integer, total_count bigint
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $fn$
  WITH accounts AS MATERIALIZED (
    SELECT a.workspace_id,a.id AS account_id,a.grant_id
    FROM facai.mail_accounts a JOIN facai.workspaces w ON w.id=a.workspace_id
    WHERE a.workspace_id=p_workspace AND w.slug='studio'
      AND a.connector='gmail' AND a.disconnected_at IS NULL
      AND a.visibility='workspace' AND a.owner_user_id IS NULL
      AND (p_account IS NULL OR a.grant_id=p_account)
  ), addresses AS MATERIALIZED (
    SELECT owned.address
    FROM facai.crm_owned_mail_addresses(p_workspace,p_subject,p_kind,p_record,false) owned(address)
    WHERE p_kind IN ('contact','company') AND owned.address=ANY(p_emails)
    UNION ALL
    SELECT p_emails[1] WHERE p_kind='participant' AND cardinality(p_emails)=1
      AND EXISTS (
        SELECT 1 FROM accounts a
        JOIN facai.mail_messages m USING(workspace_id,account_id)
        JOIN facai.mail_message_participants p
          ON (p.workspace_id,p.account_id,p.message_id)=(m.workspace_id,m.account_id,m.id)
        LEFT JOIN facai.mail_conversation_threads ct
          ON (ct.workspace_id,ct.account_id,ct.thread_id)=(m.workspace_id,m.account_id,m.thread_id)
          AND ct.unlinked_at IS NULL
        WHERE m.deleted_at IS NULL AND (m.thread_id=p_record OR ct.conversation_id=p_record)
          AND p.address_type IN ('from','to','cc') AND p.normalized_address=p_emails[1]
      )
  ), matches AS MATERIALIZED (
    SELECT DISTINCT a.workspace_id,a.account_id,a.grant_id,
           coalesce(ct.conversation_id,m.thread_id) AS logical_id,ct.conversation_id
    FROM accounts a
    JOIN facai.mail_message_participants p USING(workspace_id,account_id)
    JOIN addresses ad ON ad.address=p.normalized_address
    JOIN facai.mail_messages m
      ON (m.workspace_id,m.account_id,m.id)=(p.workspace_id,p.account_id,p.message_id)
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id,ct.account_id,ct.thread_id)=(m.workspace_id,m.account_id,m.thread_id)
      AND ct.unlinked_at IS NULL
    WHERE m.deleted_at IS NULL AND (p_kind<>'participant' OR p.address_type IN ('from','to','cc'))
  ), members AS MATERIALIZED (
    SELECT x.*,coalesce(ct.thread_id,x.logical_id) AS thread_id
    FROM matches x
    LEFT JOIN facai.mail_conversation_threads ct
      ON (ct.workspace_id,ct.account_id,ct.conversation_id)=(x.workspace_id,x.account_id,x.conversation_id)
      AND ct.unlinked_at IS NULL
  ), ranked AS MATERIALIZED (
    SELECT x.workspace_id,x.account_id,x.grant_id,x.logical_id,x.conversation_id,c.custom_subject,
           coalesce(max(m.message_at),max(t.last_activity_at),to_timestamp(0)) AS activity
    FROM members x
    JOIN facai.mail_threads t ON (t.workspace_id,t.account_id,t.id)=(x.workspace_id,x.account_id,x.thread_id)
    JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.thread_id)=(x.workspace_id,x.account_id,x.thread_id)
    LEFT JOIN facai.mail_conversations c
      ON (c.workspace_id,c.account_id,c.id)=(x.workspace_id,x.account_id,x.conversation_id)
    WHERE m.deleted_at IS NULL
    GROUP BY x.workspace_id,x.account_id,x.grant_id,x.logical_id,x.conversation_id,c.custom_subject
    HAVING p_search IS NULL OR lower(c.custom_subject) LIKE p_search
        OR bool_or(lower(t.subject) LIKE p_search OR lower(m.subject) LIKE p_search OR lower(m.snippet) LIKE p_search)
  ), page AS (
    SELECT * FROM ranked r
    WHERE p_cursor_at IS NULL OR r.activity<p_cursor_at OR (r.activity=p_cursor_at AND r.logical_id<p_cursor_id)
    ORDER BY r.activity DESC,r.logical_id DESC
    LIMIT least(greatest(coalesce(p_limit,51),1),51)
  ), items AS (
    SELECT r.logical_id,r.grant_id,r.conversation_id,r.custom_subject,
           coalesce(r.custom_subject,(array_agg(coalesce(m.subject,t.subject)
              ORDER BY m.message_at DESC NULLS LAST,m.id DESC))[1]) AS title,r.activity,
           CASE WHEN p_kind='participant' THEN '' ELSE
             (array_agg(m.snippet ORDER BY m.message_at DESC NULLS LAST,m.id DESC))[1] END AS preview,
           coalesce(bool_or(m.unread),false) AS is_unread,coalesce(bool_or(m.starred),false) AS is_starred,
           bool_or(EXISTS (SELECT 1 FROM facai.mail_attachments att
             WHERE (att.workspace_id,att.message_id)=(m.workspace_id,m.id)
               AND NOT facai.is_inline_only_archived_mail_part(att.content_disposition,att.is_inline,att.content_id)
           )) AS attached,count(*)::int AS messages,count(DISTINCT x.thread_id)::int AS providers
    FROM page r JOIN members x USING (workspace_id,account_id,logical_id)
    JOIN facai.mail_threads t ON (t.workspace_id,t.account_id,t.id)=(x.workspace_id,x.account_id,x.thread_id)
    JOIN facai.mail_messages m ON (m.workspace_id,m.account_id,m.thread_id)=(x.workspace_id,x.account_id,x.thread_id)
    WHERE m.deleted_at IS NULL
    GROUP BY r.logical_id,r.grant_id,r.conversation_id,r.custom_subject,r.activity
  )
  SELECT i.*,totals.n FROM (SELECT count(*) AS n FROM ranked) totals
  LEFT JOIN items i ON true ORDER BY i.activity DESC,i.logical_id DESC
$fn$;
REVOKE ALL ON FUNCTION facai.crm_logical_mail_page(uuid,text,text,uuid,text[],text,text,timestamptz,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.crm_logical_mail_page(uuid,text,text,uuid,text[],text,text,timestamptz,uuid,bigint) TO getrich_mail_app;
