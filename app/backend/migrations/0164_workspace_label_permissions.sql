-- Workspace labels are managed by authenticated application routes, not the
-- migration owner or background mail workers. Labels are soft-deleted.
GRANT SELECT, INSERT, UPDATE ON facai.workspace_labels TO getrich_mail_app;
GRANT SELECT, INSERT, DELETE ON facai.workspace_label_assignments TO getrich_mail_app;

-- Deletion checks must still honor historical associations, but do not need
-- their entity identifiers or any write access to the legacy relations.
GRANT SELECT (workspace_id, label_id)
  ON facai.customer_labels, facai.contact_labels,
     facai.mail_thread_labels, facai.chat_conversation_labels
  TO getrich_mail_app;
