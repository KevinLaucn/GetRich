# 搞钱办超级管理员

`GETRICH_ADMIN_EMAIL` 和 `GETRICH_ADMIN_VERIFIER` 是服务器端配置，只写入未纳入 Git 的私有 `config/app.env`。生产模式按配置的邮箱和密码校验串验证单个管理员，登录后建立服务器端会话。已有环境的旧键 `FACAI_SUPER_ADMIN_EMAIL` 和 `FACAI_SUPER_ADMIN_VERIFIER` 仍兼容。生产 HTTPS 必须提供有效管理员配置，详见[部署和生成校验串](production-https.md)。浏览器或演示登录不能取得生产管理员权限。

管理员专属页面通过服务端返回的权限项决定是否渲染；即使隐藏菜单，直接访问相应 URL 或 API 时也必须在服务端鉴权。工作区成员权限与安装级权限分开，不能因为邮箱相同就自动获得每个工作区或个人邮箱的读取权限。未明确指定管理员专属功能之前，不隐藏或删除已有页面。
