# Nylas 本机接入

这是 Mac mini 上的单用户开发入口，不是局域网版。现有局域网预览 4178 不接触凭据。只有明确运行以下命令才启用本机服务：

```sh
npm run build
FACAI_MAIL_PROVIDER=nylas PORT=4180 node scripts/preview.mjs
```

1. **在 Mac mini 本机**打开 `http://localhost:4180/settings/connections?category=mail`，打开 Nylas 配置。
2. 选择 Nylas 应用所在的 US 或 EU，输入该应用可调用 v3 API 的 API Key，点「测试连接」。应用 ID 从 Nylas 返回，不需要另填。测试不会写入配置。
3. 点「保存配置」。在 Nylas Dashboard 的 **Hosted authentication → Callback URIs** 登记 `http://localhost:4180/api/integrations/nylas/callback`（Web）。所用邮箱提供方也须已启用 Nylas connector。
4. 点「添加邮箱」，在 Nylas 和邮箱服务商页面确认授权。OAuth 返回并交换成功后，配置里会显示已授权邮箱。应用配置与邮箱授权是两个独立状态。

换 Windows 浏览器不会让该地址指向 Mac；不要在局域网 HTTP 页面提交密钥。不上传凭据到聊天，不写入前端环境文件。仅首次保存时，在 Mac 用户私有目录写入凭据文件，权限为目录 `0700`、文件 `0600`；这是开发用的文件权限隔离，不是加密凭据库。不要把该模式开放给其他用户；远程使用前需加生产鉴权、HTTPS 和安全凭据存储。授权与保存不会自动导入、同步、读取或发送邮件。

服务端只调用 Nylas 固定区域地址；OAuth state 保留五分钟，绑定 HttpOnly 回调 cookie，且只用一次。状态 API 不返回 API Key、OAuth token 或 grant ID。更换为另一 Nylas 应用或区域不会覆盖旧连接。当前没有断开和撤销授权 UI，可从 Nylas Dashboard 管理。

**设置 → 开发者 → 数据来源**（`/settings/data-source`）控制整个工作区。偏好按当前浏览器、站点和登录账号保存；切换不迁移或删除记录，也不改变 Nylas 凭据或授权。聊天、询价、首页指标、标签及 AI 未接入时显示空态，不回退到示例。CRM 的联系人、公司、来源与等级可手动录入到独立本地存储，不会跨模式混用；当前不做服务器同步。

## 真实收件箱（本机只读）

开发者的三档数据来源只替换业务数据：空状态不读取模拟缓存或 Nylas 邮件，也不保存记录；模拟数据使用原来的本地样例；真实数据使用各模块已接入的来源。结构、字段、按钮和筛选不属于模拟记录。没有记录时保留页面结构，在内容区显示空态，不虚构联系人、账号或邮件来占位。

切到真实数据后打开本机 `/mail`。三种数据来源复用邮件侧栏、列表行、操作菜单和折叠线程；真实模式只允许读取。收件箱、收件箱未读、星标、全部可查询线程，以及服务商提供的已发送、归档、垃圾邮件和废纸篓可浏览；没有独立归档文件夹时不把所有邮件冒充归档。搜索只筛选已加载摘要。每页拉取 20 个线程，游标绑定到邮箱和当前视图。列表人名是线程参与者而非最后一封的发件人。点开才读取具体消息正文，远程图片默认不加载，附件仅显示名称。右键可打开和复制主题；写信、回复、标记、移动、删除等按钮不调用真实邮箱。示例模式不请求真实邮件接口，局域网预览不暴露这些接口。

官方参考：[应用检查](https://developer.nylas.com/docs/reference/api/applications/get_application/) · [回调地址](https://developer.nylas.com/docs/reference/api/applications/get_all_callback_uris/) · [Hosted OAuth](https://developer.nylas.com/docs/v3/auth/hosted-oauth-apikey/)。
