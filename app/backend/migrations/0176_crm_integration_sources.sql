-- Earlier settings allowed archiving a platform preset. Re-enable its stable
-- identity for the connection projection without repurposing a custom source.
DO $$
DECLARE
  item record;
  display_name text;
  suffix integer;
BEGIN
  FOR item IN
    SELECT s.workspace_id, s.id, preset.name
    FROM facai.crm_sources s
    JOIN (VALUES ('site','独立站'), ('etsy','Etsy'), ('amazon','Amazon'), ('email','邮件'),
                 ('instagram','Instagram'), ('whatsapp','WhatsApp'), ('facebook','Facebook'), ('wechat','微信'))
      AS preset(code, name) ON preset.code = s.code
    WHERE s.is_preset AND s.account_subject = '' AND s.archived_at IS NOT NULL
  LOOP
    display_name := item.name;
    suffix := 0;
    WHILE EXISTS (
      SELECT 1 FROM facai.crm_sources
      WHERE workspace_id = item.workspace_id AND archived_at IS NULL
        AND lower(btrim(name)) = lower(display_name)
    ) LOOP
      suffix := suffix + 1;
      display_name := item.name || CASE WHEN suffix = 1 THEN '（集成）' ELSE '（集成 ' || suffix || '）' END;
    END LOOP;
    UPDATE facai.crm_sources SET archived_at = NULL, name = display_name
      WHERE workspace_id = item.workspace_id AND id = item.id;
  END LOOP;
END
$$;
