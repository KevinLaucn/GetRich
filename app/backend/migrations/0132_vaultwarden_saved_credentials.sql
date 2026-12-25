-- Explicit administrator opt-in to server-held master credentials.
-- Ciphertext is bound to the connection revision with the existing credential AEAD.
ALTER TABLE facai.vaultwarden_connection
  ADD COLUMN credential_owner text,
  ADD COLUMN vault_email text,
  ADD COLUMN encrypted_master_password text,
  ADD CHECK ((credential_owner IS NULL AND vault_email IS NULL AND encrypted_master_password IS NULL)
             OR (credential_owner IS NOT NULL AND vault_email IS NOT NULL AND encrypted_master_password IS NOT NULL));
