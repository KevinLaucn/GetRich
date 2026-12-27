CREATE TABLE IF NOT EXISTS facai.workspace_label_assignments (
  workspace_id uuid NOT NULL REFERENCES facai.workspaces ON DELETE RESTRICT,
  entity_type text NOT NULL CHECK (entity_type IN ('mail_thread', 'chat_conversation', 'customer', 'contact', 'task')),
  entity_ref text NOT NULL CHECK (btrim(entity_ref) <> ''),
  label_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, entity_type, entity_ref, label_id),
  FOREIGN KEY (workspace_id, label_id) REFERENCES facai.workspace_labels(workspace_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS workspace_label_assignments_entity_idx
  ON facai.workspace_label_assignments(workspace_id, entity_type, entity_ref);

CREATE INDEX IF NOT EXISTS workspace_label_assignments_label_idx
  ON facai.workspace_label_assignments(workspace_id, label_id);
