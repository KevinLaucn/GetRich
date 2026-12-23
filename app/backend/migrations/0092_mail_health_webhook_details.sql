CREATE OR REPLACE FUNCTION facai.read_local_mail_health_summary(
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
  account_recovery AS (
    SELECT
      a.id AS account_id,
      a.address,
      greatest(
        NULLIF(sr.checkpoint->>'lastRepairAt', '')::timestamptz,
        NULLIF(sr.checkpoint->>'lastSyncedAt', '')::timestamptz,
        sr.last_success_at
      ) AS recovered_at
    FROM scoped_accounts a
    LEFT JOIN sync_rows sr ON sr.account_id = a.id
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
      count(*) FILTER (WHERE w.finished_at IS NULL AND w.attempts = 0) AS pending,
      count(*) FILTER (WHERE w.finished_at IS NULL AND w.attempts > 0) AS retrying,
      count(*) FILTER (WHERE w.finished_at IS NOT NULL AND w.last_error IS NOT NULL AND w.received_at >= statement_timestamp() - interval '7 days') AS exhausted_7d,
      count(*) FILTER (WHERE w.last_error IS NOT NULL AND w.received_at >= statement_timestamp() - interval '7 days') AS errors_7d,
      count(*) FILTER (
        WHERE w.finished_at IS NOT NULL
          AND w.last_error IS NOT NULL
          AND w.received_at >= statement_timestamp() - interval '7 days'
          AND (ar.recovered_at IS NULL OR ar.recovered_at < w.finished_at)
      ) AS unresolved_errors,
      max(w.received_at) AS latest_received_at,
      max(w.finished_at) AS latest_finished_at
    FROM facai.nylas_webhook_jobs w
    JOIN account_recovery ar ON ar.account_id = w.account_id
  ),
  recent_webhook_failures AS (
    SELECT coalesce(jsonb_agg(item), '[]'::jsonb) AS items
    FROM (
      SELECT jsonb_build_object(
        'address', ar.address,
        'errorCode', w.last_error,
        'attempts', w.attempts,
        'status', CASE
          WHEN w.finished_at IS NULL AND w.attempts > 0 THEN 'retrying'
          WHEN w.finished_at IS NULL THEN 'pending'
          ELSE 'exhausted'
        END,
        'lastAttemptAt', to_char(
          coalesce(w.finished_at, w.available_at, w.received_at) AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        ),
        'reconciled', (
          w.finished_at IS NOT NULL
          AND ar.recovered_at IS NOT NULL
          AND ar.recovered_at >= w.finished_at
        )
      ) AS item
      FROM facai.nylas_webhook_jobs w
      JOIN account_recovery ar ON ar.account_id = w.account_id
      WHERE w.last_error IS NOT NULL
        AND w.received_at >= statement_timestamp() - interval '7 days'
      ORDER BY coalesce(w.finished_at, w.available_at, w.received_at) DESC, w.id DESC
      LIMIT 10
    ) latest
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
    'webhookRetrying', (SELECT retrying FROM webhook_stats),
    'webhookExhausted7d', (SELECT exhausted_7d FROM webhook_stats),
    'webhookErrors7d', (SELECT errors_7d FROM webhook_stats),
    'webhookUnresolvedErrors', (SELECT unresolved_errors FROM webhook_stats),
    'webhookRecentFailures', (SELECT items FROM recent_webhook_failures),
    'latestWebhookReceivedAt', (SELECT CASE WHEN latest_received_at IS NOT NULL
      THEN to_char(latest_received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END FROM webhook_stats),
    'latestWebhookFinishedAt', (SELECT CASE WHEN latest_finished_at IS NOT NULL
      THEN to_char(latest_finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END FROM webhook_stats),
    'sendSucceeded7d', (SELECT succeeded_7d FROM send_stats),
    'sendUnconfirmed', (SELECT unconfirmed FROM send_stats),
    'sendFailed7d', (SELECT failed_7d FROM send_stats)
  );
$fn$;

CREATE FUNCTION facai.count_local_mail_push_subscriptions(subject text)
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT count(*)::bigint
  FROM facai.mail_push_subscriptions s
  JOIN facai.users u ON u.id = s.user_id
  WHERE u.auth_subject = subject
$fn$;

REVOKE ALL ON FUNCTION facai.count_local_mail_push_subscriptions(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION facai.count_local_mail_push_subscriptions(text) TO getrich_mail_app;
