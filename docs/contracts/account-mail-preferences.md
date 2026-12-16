# 账号邮件偏好

`GET /api/account/mail-preferences` 返回账号级邮件偏好，字段以 Rust 的 `MailPreferences` 和 [生成的 OpenAPI](../../app/contracts/openapi.json) 为准。除远程图片和打开跟踪外，还包括邮件通知开关、范围、预览、声音、免打扰和发件偏好等。外链图片与打开跟踪初始关闭，不用旧的两字段示例描述完整响应。

`PATCH /api/account/mail-preferences` 接受 `MailPreferencesPatch`。未提交的字段不更新，可空字段遵守该 DTO 的语义；成功后返回保存后的完整偏好。API 不接受客户端提供的用户 ID，作用域来自服务端会话。账号级偏好不等于某个 Nylas 邮箱账号的独立设置。

生产和本机均走有效服务端会话与 PostgreSQL；无会话或服务不可用时，不写浏览器替代存储。当前偏好实现以服务端会话邮箱定位存储记录，不把现有实现描述成完整的多租户账号模型。浏览器/操作系统授权是设备能力，不由保存偏好替代。外链和跟踪见[邮件接入说明](../nylas-local.md#图片与邮件打开跟踪)，后台通知范围见[邮件 Web Push](../mail-web-push.md)。
