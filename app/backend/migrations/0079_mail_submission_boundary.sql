-- NULL deliberately means unknown (including work claimed by a previous App version).
-- Only the new worker may explicitly record that it is still before submission.
ALTER TABLE facai.background_jobs ADD COLUMN mail_submission_started boolean;
