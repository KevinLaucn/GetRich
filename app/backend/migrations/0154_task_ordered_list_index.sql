-- Unfiltered/multi-status task pages sort across status values. The existing
-- status-leading index remains important for individual board columns.
CREATE INDEX IF NOT EXISTS tasks_workspace_updated_idx
    ON facai.tasks(workspace_id, account_subject, updated_at DESC, id DESC);
