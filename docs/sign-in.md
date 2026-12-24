# 登录入口与会话

- `app/frontend/src/pages/sign-in/SignInPage.tsx`：共用中文登录页，调用实际验证入口。
- `app/frontend/src/app/AppEntry.tsx`：工作台挂载前恢复会话，处理登录页、原业务路径与退出。
- `app/frontend/src/services/auth/account-session.ts`：生产与本机真实 Web 走服务端会话 API；Windows 使用原生 HTTP 桥接及独立设备授权。服务端权限不由前端构建标记决定。
- `app/frontend/src/services/auth/demo-session.ts`：只用于独立演示，浏览器校验不能取得真实数据权限；不得在真实模式回退至示例会话。

生产使用 HTTPS、服务端管理员验证及 PostgreSQL 持久化 Web 会话摘要；最长 8 小时，不以 Redis 缓存承担鉴权。桌面授权与注销恢复见 [桌面客户端](desktop.md)。Gmail Google OAuth 用于绑定邮箱，不取代 GetRich 自身的登录身份。

退出须由服务端撤销实际会话并清理对应查询缓存，不能把删除所有本地草稿或 CRM 正式记录作为退出操作。详情见 [管理员权限](admin-auth.md) 和 [缓存隔离](architecture.md#页面状态与持久化缓存规范)。
