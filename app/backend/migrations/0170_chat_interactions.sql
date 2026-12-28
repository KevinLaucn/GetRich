-- Website history owns its message content. Remote history remains the
-- authority for bodies. Retain only scoped IDs, encrypted interaction details
-- and the evidence needed to reconcile reads and reply windows.
ALTER TABLE facai.chat_messages ADD COLUMN interaction jsonb;
ALTER TABLE facai.chat_message_state
  ADD COLUMN observed boolean NOT NULL DEFAULT false,
  ADD COLUMN echo boolean NOT NULL DEFAULT false,
  ADD COLUMN sealed_interaction text;
ALTER TABLE facai.chat_delivery_watermarks
  ADD COLUMN last_inbound_ms bigint NOT NULL DEFAULT 0,
  ADD COLUMN window_closed_ms bigint NOT NULL DEFAULT 0;
