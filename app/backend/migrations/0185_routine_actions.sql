-- Commit the boundary before leaving the database. A reclaimed lease must
-- never redeliver an action when a previous worker may already have sent it.
ALTER TABLE facai.routine_step_runs
  ADD COLUMN dispatch_state text NOT NULL DEFAULT 'ready'
  CHECK (dispatch_state IN ('ready','sending','uncertain','done'));
