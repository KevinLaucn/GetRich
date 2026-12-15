# Zernio 接入

用真实模式下的管理员账号进入「设置 → 服务连接 → 通信跟社媒 → Zernio → 配置」。API Key 可从 [Zernio 控制台](https://zernio.com) 获取，建议申请只读权限并限制到需要的 Profile。

1. 填入 API Key，点击「测试连接」。测试只读取该 Key 可访问的账号状态，不修改已保存配置，也不向社媒发消息。
2. 点击「保存配置」。后端验证凭据，再加密写入 PostgreSQL。下次打开只显示已保存状态，不会回显 Key。普通更换不需要修改 Compose 或重启。
3. 前往 Zernio 授权社交账号。Key 有效、社交账号已授权以及搞钱办能否同步私信是三件事。当前只显示连接和授权统计，没有私信同步或发帖入口。

后台使用 [Zernio REST API v2](https://zernio.com/openapi-v2.json)。权限、工作区计费限制与暂时不可达有各自的检测状态，不能当作账号未授权。Codex MCP OAuth 与应用的 API Key 无关。

升级现有部署时，用[一次性凭据导入](production-https.md)保留已有 Key；导入不覆盖数据库中更新过的配置。本机需要真实集成时，用 Rust 应用和隔离的 PostgreSQL；纯前端预览不读取真实凭据。
