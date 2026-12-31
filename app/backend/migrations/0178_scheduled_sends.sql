-- Keep the control plane separate from the potentially multi-MB MIME
-- envelope. Listing or rescheduling must not detoast or rewrite attachments.
ALTER TABLE facai.background_jobs ADD COLUMN scheduled_send jsonb;

CREATE INDEX background_scheduled_sends
ON facai.background_jobs (workspace_id, queue, job_type,
  (scheduled_send->>'scope'), next_run_at, id)
WHERE status = 'pending' AND attempts = 0 AND scheduled_send IS NOT NULL;

-- Both draft admission (including staged files) and simple admission insert
-- the same immutable envelope. Extract its optional reservation atomically.
CREATE FUNCTION facai.admit_scheduled_send() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.scheduled_send := NEW.payload->'scheduledSend';
  NEW.payload := NEW.payload - 'scheduledSend';
  RETURN NEW;
END
$fn$;

CREATE TRIGGER admit_scheduled_send
BEFORE INSERT ON facai.background_jobs
FOR EACH ROW WHEN (NEW.payload ? 'scheduledSend')
EXECUTE FUNCTION facai.admit_scheduled_send();

-- A mailbox lock, attachment binding or a competing dedupe insert can outlast
-- a short reservation. Check at commit, only for a newly admitted row. A
-- replay of an already accepted job must still return its original receipt.
CREATE FUNCTION facai.check_scheduled_send_window() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  checked_at timestamptz := clock_timestamp();
BEGIN
  IF NEW.next_run_at <= checked_at OR NEW.next_run_at > checked_at + interval '8760 hours' THEN
    RAISE EXCEPTION 'Invalid scheduled send time'
      USING ERRCODE = '23514', CONSTRAINT = 'scheduled_send_window';
  END IF;
  RETURN NULL;
END
$fn$;

CREATE CONSTRAINT TRIGGER scheduled_send_window
AFTER INSERT ON facai.background_jobs
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.scheduled_send IS NOT NULL)
EXECUTE FUNCTION facai.check_scheduled_send_window();

-- A schedule ceases to be editable at first claim, including after retries.
-- Make cancellation and disposal of the pending envelope atomic.
CREATE FUNCTION facai.retire_scheduled_send() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.scheduled_send := NULL;
  IF NEW.job_type = 'mail.send' AND NEW.status = 'cancelled' THEN
    NEW.payload := NEW.payload - 'rawMimeB64' - 'recipientEmails' - 'fromEmail';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER retire_scheduled_send
BEFORE UPDATE OF status ON facai.background_jobs
FOR EACH ROW WHEN (
  OLD.status = 'pending' AND OLD.attempts = 0 AND NEW.status <> 'pending'
  AND OLD.scheduled_send IS NOT NULL
)
EXECUTE FUNCTION facai.retire_scheduled_send();
