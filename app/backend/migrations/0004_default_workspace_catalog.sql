INSERT INTO facai.workspaces(slug,name) VALUES ('studio','发财总局') ON CONFLICT (slug) DO NOTHING;
INSERT INTO facai.workspace_settings(workspace_id)
SELECT id FROM facai.workspaces WHERE slug='studio' ON CONFLICT DO NOTHING;

-- Source describes how a customer arrived, not which list or workflow stage they occupy.
INSERT INTO facai.crm_sources(workspace_id,code,name,is_preset,sort_order)
SELECT w.id,v.code,v.name,true,v.position
FROM facai.workspaces w CROSS JOIN (VALUES
  ('site','独立站',10),
  ('etsy','Etsy',20),
  ('amazon','Amazon',30),
  ('email','邮件',40),
  ('instagram','Instagram',50),
  ('whatsapp','WhatsApp',60),
  ('facebook','Facebook',70),
  ('wechat','微信',80),
  ('referral','客户转介绍',90),
  ('manual','手动录入',100)
) v(code,name,position) WHERE w.slug='studio'
ON CONFLICT (workspace_id,code) DO NOTHING;

INSERT INTO facai.workspace_labels(workspace_id,code,name,color_token,is_preset,sort_order)
SELECT w.id,v.code,v.name,v.color,true,v.position
FROM facai.workspaces w CROSS JOIN (VALUES
  ('vip','重点客户','amber',10),
  ('returning','回头客','emerald',20),
  ('custom_print','印刷定制','indigo',30),
  ('proof_pending','等设计稿确认','violet',40),
  ('quote_followup','报价跟进','blue',50),
  ('after_sales','售后','rose',60)
) v(code,name,color,position) WHERE w.slug='studio'
ON CONFLICT (workspace_id,code) DO NOTHING;
