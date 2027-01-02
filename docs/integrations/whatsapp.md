# WhatsApp 官方 Cloud API 接入与验收

## 接入范围

第一期对应单工作区、一个自有 WhatsApp Business Account（WABA）下的一个 Phone Number ID。服务端迁移 `0180_whatsapp_cloud.sql`，沿用集成配置加密和 Chat Core 表。凭据只经管理员配置提交，读取只返回是否已保存。配置变更要求版本匹配，换号先断开。暂停保留已存凭据和历史，断开清除该服务的本地授权资料，不在 Meta 注销号码。两者均停止本站该连接的收发。

- [官方开始指南](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started)提供测试业务账号、测试发送号码和开发者后台的接收号码列表。首次只选自有测试资产和明确同意的测试接收号码。接口校验号码属于指定 WABA，不保证它是沙盒号，也不替代平台的收件人白名单、同意、模板审核或计费规则。
- 独立 Cloud API 模式由当前应用直接对接。已有 Zernio 连接各用各自的 connectionId 和授权，不迁移、不注销、不改变已有订阅或接收方。切勿把同一真实资产同时交给多套入站路径做测试。
- [Coexistence](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users) 是符合资格的 WhatsApp Business App 号码通过专用 Embedded Signup 流程接入。这里没有实现客户嵌入式注册、App 历史同步、双端消息镜像或正式商业开户。自有测试成功不代表通过 Tech Provider 或共存资格审核。

## 管理员演示流程

1. 在「设置 → 渠道 → WhatsApp → 配置」填写 WABA ID、电话号码 ID、访问令牌、App Secret、Webhook 验证令牌。测试接收号码填写带国家码的数字。令牌需具备对应资产的 `whatsapp_business_management` 与 `whatsapp_business_messaging` 权限。留空保留已有密钥。开启时用 Graph `/{WABA-ID}/phone_numbers` 核对号码归属，成功后进入待验签。
2. 在 Meta 配置页面显示的 HTTPS 回调 `/webhooks/meta/whatsapp`，用相同验证令牌完成 GET 挑战。订阅 WABA 的 messages 字段并确认应用已订阅对应业务账号。本站不会自行更改订阅。POST 以原始请求体验签，按 object、业务账号和号码匹配。收到匹配的签名消息或回执才显示已连接。授权失效需更新令牌，不能用应用挑战成功证明授权有效。[事件字段](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages)
3. 在「消息模板」刷新列表或翻页，核对语言、类别、状态及平台提供的拒绝原因。可创建 UTILITY、MARKETING 的文本正文模板，创建时可使用连续位置参数 {{1}} 至 {{10}}，每项需提供虚构示例。本站限制正文及发送时替换参数后的正文各不超过 1024 字，不含静态页眉和页脚。审批和复审由 Meta 完成，点击刷新读取当前状态。不支持的模板保留可查看状态，不开放发送。[模板管理 API](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/message-template-api)
4. 选择已批准的兼容模板，可以包含静态文本页眉、页脚。核对展开的文字、测试号码后确认发送。后端从选中页核对模板归属、审批、版本和号码，消息走 Chat Core 的持久化发送记录。平台受理、等待质量审核、发出、送达、已读、失败分别处理。发送结果不明时先在设备端核对，再用相同的名称、语言、接收号码和参数「核对上次发送」，至少等待一分钟才能由管理员记录结果。已暂停或停用的兼容模板可以从「核对记录」进入。核对操作读取本站发送记录，不再次请求 Meta，不重发，不生成送达回执。[发送接口](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)和[模板发送节奏](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-pacing)
5. 在测试设备回复后，进入聊天查看会话、未读及回执。只有签名入站的客户消息开启 24 小时普通回复窗口。测试发送指定的号码只限制设置页的模板发送，正常会话只能按当前连接和已存在的对端回复。历史从本站首次记录开始，本地分页，不承诺回拉此前的 WhatsApp 历史。[Chat Core 约束](chat-core-review.md)
6. [Tech Provider 申请](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/get-started-for-tech-providers)需按后台实际要求完成企业验证及上述两项权限的高级访问审核。录屏分别展示本站发消息并在获准测试接收端收到，以及本站创建模板并提交审核。遮挡个人信息及凭据。隔离测试截图不能代替真实申请材料。

## 测试号码与故障核对

- 先在 [Meta 的 WhatsApp 用例](https://developers.facebook.com/documentation/development/create-an-app/whatsapp-use-case) 的 API 设置中确认测试发送号，并验证自有接收号。按[新版账户模型](https://developers.facebook.com/documentation/business-messaging/whatsapp/account-model-evolution)，这里的业务账号 ID 使用 Messaging account ID（沿用原 WABA ID），电话号码 ID 仍用 Phone Number ID。不要用实际手机号或 WhatsApp account ID 代替这两个 ID。
- 「刷新状态」只在当前号码已启用且已验证时向 Graph 核对号码归属。令牌明确失效或完整号码列表中已无当前号码时，对应连接停止收发。超时、响应异常和临时故障不撤销凭据。该操作不会续期令牌，也不会代替签名事件。公网回调需支持 GET 验证及最多 3 MiB 的 POST 请求，包括反向代理的请求体限制。见 [官方回调说明](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview)。
- [Meta 错误码](https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes) 131030 表示接收号码未在允许列表，131005 提示检查权限，132000、132012 提示检查参数，132001、132015、132016 需刷新并核对模板资格。明确拒绝后可以手动重新确认发送。超时或结果未知时不得自动重发。
- 核对时先匹配当前连接、接收号码、模板内容指纹和原请求 ID。已受理只证明平台接收请求，人工核对不作送达凭证。没有精确记录才查找同内容的待核对提交，查不到记录也不能据此断定未发送。

## 数据与媒体

- 单聊消息以对端号码或平台提供的 BSUID 路由。按已验证的号码、连接、授权代次和消息 ID 归属回执；不凭显示名合并客户。模板受理回传不同 wa_id 时按返回值记录对端。支持引用回复与标读，交互回复仅展示已给出的文字，不接入群聊或营销群发。[身份字段](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids)
- 已配置私有对象存储时使用现有附件机制。图片 JPEG/PNG 至多 5 MiB，音视频与文档受本站 10 MiB 和平台格式限制，含 MP3、MP4、OGG、PDF 和 TXT。Cloud 入站媒体 ID 随当前授权加密保存，以事件时间计算最多 7 天，后台换取短时下载 URL 并保存校验后的文件。过期、未配置存储及不兼容格式使用占位，不把临时链接作为永久地址。[媒体说明](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media)
- 单元测试使用本地 Graph 应答。PostgreSQL 验收覆盖签名事件、去重、暂停、回执、模板请求并发与人工核对。浏览器 `integration-settings.mjs --whatsapp-cloud-only` 使用合成站内 API，追加 `--desktop` 覆盖模拟 Tauri HTTP 桥接。实际授权、第三方回调可达性、媒体传输、模板审批及实机收发须另行联调。
