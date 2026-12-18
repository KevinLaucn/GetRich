-- 0043_agent_codex.sql
-- Unified Agent runtime persistence and OpenAI Codex integration lifecycle support.

DO $$
DECLARE
  con_name text;
BEGIN
  SELECT c.conname INTO con_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'facai'
    AND t.relname = 'integration_settings'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%provider%';
  IF con_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE facai.integration_settings DROP CONSTRAINT %I', con_name);
  END IF;
END $$;

ALTER TABLE facai.integration_settings
  ADD CONSTRAINT integration_settings_provider_check
  CHECK (provider IN ('nylas', 'zernio', 'openai-codex'));

CREATE TABLE IF NOT EXISTS facai.agent_preferences (
  account_subject text PRIMARY KEY CHECK (btrim(account_subject) <> ''),
  default_provider_id text,
  default_model_id text,
  default_reasoning_effort text CHECK (
    default_reasoning_effort IS NULL OR
    default_reasoning_effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh')
  ),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS facai.agent_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_subject text NOT NULL CHECK (btrim(account_subject) <> ''),
  title text NOT NULL DEFAULT '新对话' CHECK (btrim(title) <> '' AND char_length(title) <= 200),
  purpose text NOT NULL DEFAULT 'assistant' CHECK (btrim(purpose) <> ''),
  provider_id text NOT NULL CHECK (btrim(provider_id) <> ''),
  model_id text NOT NULL CHECK (btrim(model_id) <> ''),
  reasoning_effort text CHECK (
    reasoning_effort IS NULL OR
    reasoning_effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh')
  ),
  provider_session_ref text,
  route_context text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_sessions_account_updated_idx
  ON facai.agent_sessions(account_subject, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS facai.agent_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES facai.agent_sessions(id) ON DELETE CASCADE,
  account_subject text NOT NULL CHECK (btrim(account_subject) <> ''),
  role text NOT NULL CHECK (role IN ('system', 'user', 'assistant')),
  content text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'completed' CHECK (
    status IN ('queued', 'starting', 'running', 'streaming', 'completed', 'cancelled', 'failed', 'interrupted')
  ),
  sequence bigint NOT NULL CHECK (sequence >= 1),
  provider_id text,
  model_id text,
  input_tokens bigint,
  output_tokens bigint,
  cached_tokens bigint,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, sequence)
);

CREATE INDEX IF NOT EXISTS agent_messages_session_seq_idx
  ON facai.agent_messages(session_id, sequence ASC, id ASC);

CREATE TABLE IF NOT EXISTS facai.agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES facai.agent_sessions(id) ON DELETE CASCADE,
  account_subject text NOT NULL CHECK (btrim(account_subject) <> ''),
  provider_id text NOT NULL,
  model_id text NOT NULL,
  purpose text NOT NULL DEFAULT 'assistant',
  status text NOT NULL CHECK (
    status IN ('queued', 'starting', 'running', 'streaming', 'completed', 'cancelled', 'failed', 'interrupted')
  ),
  input_tokens bigint,
  output_tokens bigint,
  cached_tokens bigint,
  client_request_id text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  error_code text
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_client_req_uidx
  ON facai.agent_runs(account_subject, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS agent_runs_account_time_idx
  ON facai.agent_runs(account_subject, started_at DESC);

REVOKE ALL ON
  facai.agent_preferences,
  facai.agent_sessions,
  facai.agent_messages,
  facai.agent_runs
  FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  facai.agent_preferences,
  facai.agent_sessions,
  facai.agent_messages,
  facai.agent_runs
  TO getrich_mail_app;
