# 账号邮件偏好

`GET /api/account/mail-preferences` 返回两个布尔值，初次读取时均为 `false`：

```json
{
  "mailRemoteImagesEnabled": false,
  "mailOpenTrackingEnabled": false
}
```

`PATCH /api/account/mail-preferences` 接受其中一个或两个布尔字段，返回保存后的完整偏好。更新某个开关不会覆盖另一项。接口不接受邮箱、工作区或用户 ID；账号来自服务端会话。两个选项跟随登录搞钱办的账号，而不是 Nylas 已连接的邮箱账号。

当前仅限本机 Docker 开发环境，沿用开发账号的邮箱和密码，由服务端验证并签发短期 HttpOnly 会话。生产没有启用这套开发验证；接入真实认证后需使用其不可变用户 ID。请勿公开转发开发服务。没有会话或服务不可用时，客户端不写入浏览器替代存储，正文外链和跟踪默认关闭。不迁移旧浏览器中的值。跟踪配置仍须满足 [跟踪服务条件](../docs/nylas-local.md#图片与邮件打开跟踪)。
