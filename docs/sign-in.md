# 登录入口与会话

- `app/frontend/src/pages/sign-in/SignInPage.tsx`：共用中文登录页，调用实际验证入口。
- `app/frontend/src/app/AppEntry.tsx`：工作台挂载前恢复会话，处理登录页、原业务路径与退出。
- `app/frontend/src/services/auth/account-session.ts`：生产与本机真实 Web 走服务端会话 API；Windows 使用原生 HTTP 桥接及独立设备授权。服务端权限不由前端构建标记决定。
- `app/frontend/src/services/auth/demo-session.ts`：只用于独立演示，浏览器校验不能取得真实数据权限；不得在真实模式回退至示例会话。

生产使用 HTTPS、服务端管理员验证及 PostgreSQL 持久化 Web 会话摘要；最长 8 小时，不以 Redis 缓存承担鉴权。桌面授权与注销恢复见 [桌面客户端](desktop.md)。Gmail Google OAuth 用于绑定邮箱，不取代 GetRich 自身的登录身份。

退出须由服务端撤销实际会话并清理对应查询缓存，不能把删除所有本地草稿或 CRM 正式记录作为退出操作。详情见 [管理员权限](admin-auth.md) 和 [缓存隔离](architecture.md#页面状态与持久化缓存规范)。

## 公开政策与数据删除

登录页提供隐私政策、服务条款和数据删除说明。Web 使用当前站点的绝对路径，桌面端使用已验证的工作区服务器在系统浏览器打开。三页由 Vite 分别打包为静态 HTML，Rust 按路径提供正文，无需 JavaScript、登录会话或重定向。

| Meta 应用设置 | 部署后核验的 URL | 前端源文件 |
| --- | --- | --- |
| Privacy Policy URL | https://app.chnprints.com/privacy | `app/frontend/privacy.html` |
| Terms of Service URL | https://app.chnprints.com/terms | `app/frontend/terms.html` |
| Data Deletion Instructions URL | https://app.chnprints.com/data-deletion | `app/frontend/data-deletion.html` |

使用 [Meta 基本设置](https://developers.facebook.com/docs/development/create-an-app/app-dashboard/basic-settings/) 的子域名时，核对实际应用域名和 HTTPS 可达性。应在未登录、禁用 JavaScript 的环境核验 GET 返回对应正文，HEAD 返回 200，并检查反向代理没有拦截这些路径。数据删除使用[公开说明方式](https://developers.facebook.com/docs/development/create-an-app/app-dashboard/data-deletion-callback/)，不要将说明页登记为回调接口。

上线前由运营方确认主体、可用的联系渠道、备份保留安排和实际接入服务，指定处理人并演练一次申请。当前提供原沟通渠道和管理员人工受理说明，未设置专用邮箱或自动删除接口。收到申请后，处理人应通过原渠道核实身份和范围，按需停止关联同步，逐项核对业务库、附件、缓存、本地副本、第三方存储和备份，记录处理结果及必要保留依据并反馈给申请人。仅退出登录或撤销授权无法完成数据删除。
