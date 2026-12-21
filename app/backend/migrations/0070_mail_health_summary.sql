CREATE FUNCTION facai.read_local_mail_health_summary(
  app_id text,
  region text
)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  WITH scoped_accounts AS (
    SELECT a.id, a.address, a.provider, a.grant_id, a.disconnected_at
    FROM facai.mail_accounts a
    WHERE a.provider_application_id = app_id AND a.provider_region = region
    ORDER BY a.address ASC, a.id ASC
  ),
  msg_counts AS (
    SELECT m.account_id, count(*) FILTER (WHERE m.deleted_at IS NULL) AS active_count
    FROM facai.mail_messages m
    JOIN scoped_accounts a ON a.id = m.account_id
    GROUP BY m.account_id
  ),
  sync_rows AS (
    SELECT s.account_id, s.checkpoint, s.last_success_at
    FROM facai.mail_sync_state s
    JOIN scoped_accounts a ON a.id = s.account_id
    WHERE s.sync_scope = 'nylas-archive-v1'
  ),
  account_json AS (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'accountId', a.grant_id,
      'address', a.address,
      'provider', coalesce(a.provider, 'unknown'),
      'connected', a.disconnected_at IS NULL,
      'disconnectedAt', CASE WHEN a.disconnected_at IS NOT NULL
        THEN to_char(a.disconnected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
      'syncState', coalesce(sr.checkpoint->>'state', 'idle'),
      'syncError', sr.checkpoint->>'error',
      'syncAttempts', coalesce((sr.checkpoint->>'attempts')::int, 0),
      'localMessageCount', coalesce(mc.active_count, 0),
      'lastSyncedAt', sr.checkpoint->>'lastSyncedAt',
      'lastFullAt', sr.checkpoint->>'lastFullAt',
      'lastRepairAt', sr.checkpoint->>'lastRepairAt',
      'lastCompletedAt', coalesce(
        sr.checkpoint->>'lastCompletedAt',
        CASE WHEN sr.last_success_at IS NOT NULL
          THEN to_char(sr.last_success_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
      ),
      'nextAt', sr.checkpoint->>'nextAt'
    ) ORDER BY a.address ASC, a.id ASC), '[]'::jsonb) AS items
    FROM scoped_accounts a
    LEFT JOIN msg_counts mc ON mc.account_id = a.id
    LEFT JOIN sync_rows sr ON sr.account_id = a.id
  ),
  webhook_stats AS (
    SELECT
      count(*) FILTER (WHERE w.finished_at IS NULL) AS pending,
      count(*) FILTER (WHERE w.last_error IS NOT NULL AND w.received_at >= statement_timestamp() - interval '7 days') AS errors_7d,
      max(w.received_at) AS latest_received_at,
      max(w.finished_at) AS latest_finished_at
    FROM facai.nylas_webhook_jobs w
    JOIN scoped_accounts a ON a.id = w.account_id
  ),
  send_stats AS (
    SELECT
      count(*) FILTER (WHERE j.status = 'succeeded' AND j.updated_at >= statement_timestamp() - interval '7 days') AS succeeded_7d,
      count(*) FILTER (WHERE j.status = 'blocked') AS unconfirmed,
      count(*) FILTER (WHERE j.status = 'failed' AND j.updated_at >= statement_timestamp() - interval '7 days') AS failed_7d
    FROM facai.background_jobs j
    WHERE j.queue = 'mail_send'
      AND j.job_type = 'mail.send'
      AND coalesce(j.payload->>'not_admitted', 'false') <> 'true'
      AND j.payload->>'app_id' = app_id
      AND j.payload->>'region' = region
  )
  SELECT jsonb_build_object(
    'accounts', (SELECT items FROM account_json),
    'webhookPending', (SELECT pending FROM webhook_stats),
    'webhookErrors7d', (SELECT errors_7d FROM webhook_stats),
    'latestWebhookReceivedAt', (SELECT CASE WHEN latest_received_at IS NOT NULL
      THEN to_char(latest_received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END FROM webhook_stats),
    'latestWebhookFinishedAt', (SELECT CASE WHEN latest_finished_at IS NOT NULL
      THEN to_char(latest_finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END FROM webhook_stats),
    'sendSucceeded7d', (SELECT succeeded_7d FROM send_stats),
    'sendUnconfirmed', (SELECT unconfirmed FROM send_stats),
    'sendFailed7d', (SELECT failed_7d FROM send_stats)
  );
$fn$;

REVOKE ALL ON FUNCTION facai.read_local_mail_health_summary(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.read_local_mail_health_summary(text, text) TO getrich_mail_app;
