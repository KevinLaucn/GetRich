-- 0150: retire unused unsafe runtime privileges, retaining published schema
-- and historical data. Legacy test fixtures still exercise selected read and
-- upgrade functions; do not remove their historical definitions.
REVOKE EXECUTE ON FUNCTION facai.gmail_mark_message_deleted(uuid,uuid,text,timestamptz)
 FROM getrich_mail_app,getrich_mail_sync;
REVOKE EXECUTE ON FUNCTION facai.record_nylas_hard_bounce(text,text,text,text,text,smallint)
 FROM getrich_mail_webhook;
REVOKE EXECUTE ON FUNCTION facai.get_nylas_mail_delivery_failure(text,text,text,uuid),
 facai.recent_nylas_outbox_bounces(text,text,text,text)
 FROM getrich_mail_app;
REVOKE EXECUTE ON FUNCTION facai.prune_nylas_webhook_jobs(text,text)
 FROM getrich_mail_sync;
