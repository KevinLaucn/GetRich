BEGIN;
SET LOCAL ROLE getrich_mail_app;
DO $$
DECLARE
    subject text;
    prefs record;
BEGIN
    FOREACH subject IN ARRAY ARRAY['production-admin:prefs-v7@example.test','local-preview:prefs-v7@example.test']
    LOOP
        SELECT * INTO STRICT prefs FROM facai.update_local_account_mail_preferences_v7(
          subject,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,false,NULL,false);
        IF prefs.auto_archive_on_send IS DISTINCT FROM false
          OR prefs.chat_notifications_enabled IS DISTINCT FROM false THEN
          RAISE EXCEPTION 'An authenticated preference PATCH did not preserve false values';
        END IF;
        SELECT * INTO STRICT prefs FROM facai.update_local_account_mail_preferences_v7(
          subject,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,true,NULL,NULL);
        IF prefs.auto_archive_on_send IS DISTINCT FROM true
          OR prefs.chat_notifications_enabled IS DISTINCT FROM false THEN
          RAISE EXCEPTION 'Updating the send action overwrote the unrelated chat preference';
        END IF;
        SELECT * INTO STRICT prefs FROM facai.read_local_account_mail_preferences_v7(subject);
        IF prefs.auto_archive_on_send IS DISTINCT FROM true
          OR prefs.chat_notifications_enabled IS DISTINCT FROM false THEN
          RAISE EXCEPTION 'Readback did not match the persisted patch';
        END IF;
    END LOOP;
END
$$;
ROLLBACK;
