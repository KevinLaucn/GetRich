# 登录入口（本地演示）

- `app/frontend/src/pages/sign-in/SignInPage.jsx`：中文登录页，复用 ReUI 渐变背景、标识和组件。界面只调用注入的验证函数。
- `app/frontend/src/app/AppEntry.jsx`：在工作台挂载之前检查演示会话，处理 `/sign-in`、原业务页返回和退出。
- `app/frontend/src/services/auth/demo-session.js`：演示验证与会话存取。固定账号的带盐校验值放在已忽略的 `app/frontend/.env.demo.local`；明文不进入构建。账号验证在浏览器内进行，不发网络请求。
- 桌面左下角账户菜单和手机导航抽屉内的账户菜单都有「退出登录」。退出只清除当前标签页演示会话，不清空草稿和其他本地数据。

浏览器端校验与会话存储不是访问控制，预览仅能使用模拟数据。以后接真实账户时，保留页面，在服务层接入后端会话，并由服务端保护业务 API 和数据；不能只靠前端路由检查。接入真实数据前改用 HTTPS。

Google 和 Apple 目前是明确禁用的界面占位，不发起 OAuth、不跳过邮箱验证。后续接入真正的身份服务及回调后，再分别启用。
