-- Existing verifiers remain usable. Only an explicit reset can supply a
-- password for a credential issued before encrypted storage was supported.
ALTER TABLE facai.webdav_credentials
    ADD COLUMN encrypted_app_password text
        CHECK (encrypted_app_password IS NULL OR
               (status = 'active' AND octet_length(encrypted_app_password) BETWEEN 1 AND 4096));
