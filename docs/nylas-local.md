# Nylas 本机接入

这是 Mac mini 上的单用户开发入口，不是局域网版。现有局域网预览 4178 不接触凭据。只有明确运行以下命令才启用本机服务：

```sh
npm run build
FACAI_MAIL_PROVIDER=nylas PORT=4180 node app/backend/legacy-node/entries/preview.mjs
```

1. **在 Mac mini 本机**打开 `http://localhost:4180/app/settings/connections?category=mail`，打开 Nylas 配置。
2. 选择 Nylas 应用所在的 US 或 EU，输入该应用可调用 v3 API 的 API Key，点「测试连接」。应用 ID 从 Nylas 返回，不需要另填。测试不会写入配置。
3. 点「保存配置」。在 Nylas Dashboard 的 **Hosted authentication → Callback URIs** 登记 `http://localhost:4180/api/integrations/nylas/callback`（Web）。所用邮箱提供方也须已启用 Nylas connector。
4. 点「添加邮箱」，在 Nylas 和邮箱服务商页面确认授权。OAuth 返回并交换成功后，配置里会显示已授权邮箱。应用配置与邮箱授权是两个独立状态。

换 Windows 浏览器不会让该地址指向 Mac；不要在局域网 HTTP 页面提交密钥。不上传凭据到聊天，不写入前端环境文件。仅首次保存时，在 Mac 用户私有目录写入凭据文件，权限为目录 `0700`、文件 `0600`；这是开发用的文件权限隔离，不是加密凭据库。不要把该模式开放给其他用户；远程使用前需加生产鉴权、HTTPS 和安全凭据存储。授权与保存不会自动导入、同步、读取或发送邮件。

服务端只调用 Nylas 固定区域地址；OAuth state 保留五分钟，绑定 HttpOnly 回调 cookie，且只用一次。状态 API 不返回 API Key、OAuth token 或 grant ID。更换为另一 Nylas 应用或区域不会覆盖旧连接。断开连接需要在邮箱设置中明确确认，见下文。

**设置 → 开发者 → 数据来源**（`/app/settings/data-source`）控制整个工作区。偏好按当前浏览器、站点和登录账号保存；切换不迁移或删除记录，也不改变 Nylas 凭据或授权。聊天、询价、首页指标、标签及 AI 未接入时显示空态，不回退到示例。CRM 的联系人、公司、来源与等级可手动录入到独立本地存储，不会跨模式混用；当前不做服务器同步。

## 真实收件箱（本机，默认只读）

开发者的三档数据来源只替换业务数据：空状态不读取模拟缓存或 Nylas 邮件，也不保存记录；模拟数据使用原来的本地样例；真实数据使用各模块已接入的来源。结构、字段、按钮和筛选不属于模拟记录。没有记录时保留页面结构，在内容区显示空态，不虚构联系人、账号或邮件来占位。

切到真实数据后打开本机 `/app/mail`。三种数据来源复用邮件侧栏、列表行、操作菜单和折叠线程。收件箱、收件箱未读、星标、全部可查询线程，以及服务商提供的已发送、归档、垃圾邮件和废纸篓可浏览；没有独立归档文件夹时不把所有邮件冒充归档。搜索只筛选已加载摘要。每页拉取 20 个线程，游标绑定到邮箱和当前视图。列表人名是线程参与者而非最后一封的发件人。界面点开才读取正文，启用归档时优先读取本地数据库；外链图片默认不加载，普通附件点击文件名后再下载。右键可打开和复制主题；移动、删除未接真实邮箱。示例模式不请求真实邮件接口，局域网预览不暴露这些接口。

真实邮箱侧栏只有「收件箱」显示未读徽章，读取当前所选账号的收件箱 `unread_count`，不按当前页线程数估算。当文件夹没有提供计数时不显示徽章；临时请求失败保留最近一次成功结果。页面可见时每分钟更新，切回页面或点刷新也会重新读取；关闭未读提示或进入免打扰时停止查询未读数。「所有邮件」使用独立的低频计数请求，仅读取邮件 ID 做分页去重，不预加载列表或正文；只有读到末页才显示完整的邮件封数。遇到失败、循环游标或预算用尽，不将下限当总数；本页若已有准确结果则保留。服务端只缓存计数，准确结果 30 分钟后更新。

文件夹、邮件线程和线程内邮件每页最多请求 15 条。列表和详情首次只加载一页，点击「加载更多」才读取下一页。只读邮件请求遇到 429 时优先等待 `Retry-After` 指定时间，否则按约 1、2、4 秒加随机抖动退避，最多自动重试 3 次；切换页面或邮箱会取消对应请求和等待。发送、更新已读等写操作不自动重试。

官方参考：[应用检查](https://developer.nylas.com/docs/reference/api/applications/get_application/) · [回调地址](https://developer.nylas.com/docs/reference/api/applications/get_all_callback_uris/) · [Hosted OAuth](https://developer.nylas.com/docs/v3/auth/hosted-oauth-apikey/)。
## 本地真实邮件读写

- 收件箱按邮箱的 Inbox 文件夹读取线程，点击刷新可重新拉取；未读数从 Inbox 文件夹统计读取。正文缺失时，展开单封邮件按消息读取。保留表格、常见颜色、对齐和内边距，只采用安全的内联样式，禁用邮件脚本、样式表和可加载资源的 CSS。内嵌 CID 栅格图片从当前邮件读取，与外链图片开关分开。
- 已读／未读显式更新整个对话，成功后刷新收件箱未读数。回复按选中的原邮件传入回复标识；Gmail / Microsoft 使用消息 ID，IMAP 类邮箱使用 RFC 822 Message-ID。默认使用 Reply-To（如果有），并排除自己、去除重复收件人。转发不继承会话 ID，引用正文并从原授权邮箱重新取附件。找不到完整正文或超限则不发出，不静默丢弃附件。
- 发信使用 Nylas JSON 请求，正文与 Base64 附件合计上限 2.9 MB。编辑器粘贴的图片作为 CID 附件。结果不明时先查「已发送」，只允许在有效期内按原发送编号重试；不会自动重发。定时发送与远程草稿不在本次范围内。
- 设置 → 邮件 → 发件偏好可以为每个已授权邮箱单独保存发件昵称。昵称存在 PostgreSQL，写信、回复和转发均使用该邮箱保存的昵称；留空时由邮箱服务商使用默认发件名称。设置不会改变邮箱地址或授权。
- **真实写入默认关闭。** 只有隔离、单用户的本地 Docker 开发预览才能通过 `FACAI_LOCAL_MAIL_WRITES=1` 显式启用。须使用仅回环的端口映射，不通过隧道、反代或局域网共享这套开发服务。新增的本机账号会话仅用于邮件偏好，不保护其他 Nylas 路由；生产环境需要服务端会话、工作区／邮箱权限与邮件发信审计，不能直接开放这些写入端点。若邮箱仅授权只读权限，需更新 OAuth 授权范围并重新绑定。

官方参考：[邮件读取与更新](https://developer.nylas.com/docs/v3/email/messages/)、[回复](https://developer.nylas.com/docs/cookbook/email/threads/reply-to-a-thread/)、[转发与原附件](https://developer.nylas.com/docs/cookbook/email/forward-email/)、[发信幂等](https://developer.nylas.com/docs/v3/email/idempotent-send/)。

## 图片与邮件打开跟踪

- 设置 → 邮件 → 图片与跟踪。两项默认关闭。本机 Docker 开发环境通过已登录的账号读写 PostgreSQL 的 `account_mail_preferences`，切换即保存，刷新或换浏览器登录后沿用。不迁移未认证的旧浏览器值。其他环境未接入服务端账号之前禁用这两项设置。外链图片开启后，仅在阅读正文时由浏览器加载 HTTPS 图片，不发送来源页面，不加载明显的 1×1 像素和搞钱办自己的跟踪链接。外部图源仍可能通过请求推断邮件曾被打开；这不是匿名代理。
- 跟踪开启仅影响之后发送的可跟踪邮件，关闭后隐藏列表和详情对勾并停止为新信添加像素，不能从已经送达的邮件里撤回图片链接。灰勾表示尚未检测到加载，彩色表示检测到加载。邮件客户端预加载或拦截图片会产生误报或漏报，不当成收件人阅读证明。
- 参考 Macro 的独立回执表：`facai.mail_read_receipts` 按工作区与邮箱关联，记录服务商消息／线程 ID、令牌摘要和首次加载时间。不保存 IP、浏览器信息或正文。因为邮件仍按需读取，回执不要求邮件先完整同步进 `mail_messages`。列表取线程内最近一封启用跟踪的发件状态，详情显示单封状态。
- **部署时再接公开端点。** 当前 Nylas Sandbox 不支持它自己的跟踪开关，本项目仅通过 Nylas 发送邮件，追踪图片使用独立服务。应用的 localhost 写入接口不需要、也不能开放给公网。按仓库模板运行 `mail-tracking` Compose profile，设置独立的 `FACAI_PIXEL_DB_PASSWORD_SOURCE`，应用迁移后执行 `scripts/facai-db.sh pixel-role`。只把 HTTPS 专用域名的 `/mail-open/` 反代到本机 4181，并禁用该路由的访问日志与缓存。对外验证独立图片端点后才给应用设置 `FACAI_MAIL_PIXEL_ORIGIN`；没有地址时不添加像素。

## 邮件线程链接

真实邮箱线程使用 `/app/mail?thread=<UUID>`，独立链接不带列表 Tab；列表使用如 `/app/mail?tab=inbox`。从列表点开时浏览器在当前历史项保留返回位置，不把它放进复制链接。旧路径与包含 Tab 的线程链接会转到独立地址。刷新或重新打开时，后端从 `facai.mail_threads` 按当前工作区及 Nylas 邮箱绑定解析本地 UUID，不依赖列表或内存分页游标。线程链接映射本身不包含正文；正文归档由独立同步任务处理。线程链接不是公开分享链接；仍受当前本机范围与登录入口约束。

### 阅读正文与未来的 AI 摘要

详情页使用 Nylas 原始正文，在隔离的阅读区保留可安全展示的排版；签名、引用不因 AI 清理而消失，CID 附件和外链图片继续按现有规则加载。

未来要做摘要或全文检索预处理时，另在服务端按用户有权读取的邮箱和消息来调用 [Nylas Clean Messages](https://developer.nylas.com/docs/v3/email/parse-messages/)。清理结果仅供 AI/索引使用，不覆盖原邮件，也不在接收或打开邮件时调用。清理可能移除报价表、引用或签名；问题需要这些证据时按需补读相关原文。当前没有接入 AI，也没有新增清理请求。

本地开发预览运行时，用 `node scripts/browser/mail-reader.mjs` 回归：模拟 Nylas 和账号接口，并阻止真实图片请求。

部署到服务器后，可按 [Nylas Webhook 部署说明](nylas-webhook.md) 启用独立接收和同步进程。本机开发端无需对公网开放。

## 邮箱与品牌头像

- 本人 Google 头像直接通过 Nylas 获取：读取当前绑定的 `GET /v3/grants/{id}`，确认 provider 与邮箱，再使用其 `provider_user_id` 调用 `GET /v3/grants/{id}/contacts/{provider_user_id}?profile_picture=true`。当前 Google 账号已实测返回图片；本人不必出现在通讯录中，也不依赖授权 `id_token` 的可选 `picture` 字段。图片按 grant 做有界的 5 分钟内存缓存，重启后重新读取，无需再授权。此 ID 用法以当前 Google 账号实测为依据，不假设其他提供方支持。
- 授权回调中的 `id_token.picture` 仅作后备照片元数据，不用于登录或授权；校验其 subject 和邮箱后保存头像地址，不保存 token。回调只记录固定采集状态码，不记录令牌和个人信息。
- 外部发件人优先读取 `default._bimi.<发件域名>` 的 Logo，无记录时查询其可注册主域名；Google 无公开 BIMI 图片时使用 [Google 官方图标](https://www.gstatic.com/images/branding/product/1x/googleg_48dp.png)。图片用于品牌识别，不显示认证蓝勾。没有品牌图片才回退联系人照片和首字母，避免 Google 自动生成的联系人字母图遮住品牌 Logo。
- 图像由服务端按需获取，限制 HTTPS、公网地址、重定向、大小及超时；BIMI SVG 转换为 PNG，页面不执行 SVG 或直接请求品牌图片。按域名及邮箱分别做有界的 5 分钟内存缓存；本人头像不回退为邮箱服务商 Logo。图片与正文远程图片开关分别处理。
- 验证：`node --test scripts/tests/mailbox-avatars.test.mjs scripts/tests/nylas-contact-picture.test.mjs`；`node scripts/browser/mail-reader.mjs`。

## 本机后台邮件归档

运行 `scripts/facai-db.sh migrate` 后，可在可信的单用户 Docker **开发**预览中通过 `FACAI_LOCAL_MAIL_SYNC=1` 启用。Compose 默认关闭，启用后只重新创建应用容器，不重启 PostgreSQL。关闭此开关停止归档任务，不会删除已归档数据，也不会改变 Nylas 邮箱。不要通过局域网、公网或反向代理共享本机开发接口。

在「设置 → 邮件」对应账号行的操作按钮左侧显示已归档数量，不在邮件侧边栏重复显示；同步条显示「已完成 / 总封数」；正在统计或上下游的统计口径不同时，总数显示「—」。同步状态和正文寿命不依附前端窗口。现有邮箱列表和计数仍走 Nylas，完整历史搜索界面尚未切换。详见[归档与同步进度契约](contracts/mail-archive.md)。

### 邮箱连接详情与发件偏好

「设置 → 邮件」的三点菜单把授权状态、权限和测试都放在同一个「连接详情」弹窗。收件、发件和联系人读权限按服务商实际返回的 scope 映射；没有 scope（如部分 IMAP）时显示「无法确认」，不猜权限。不展示 API Key、密码、令牌或底层配置。测试只读一条邮件 ID，不发信、不改已读状态。Webhook 展示本部署指定的 Nylas 目标状态和已订阅的邮件事件；启用不代表已收到投递，未指定则显示「未配置」。

真实数据模式对接已授权邮箱。模拟数据模式复用同一界面和安全确认流程，但操作仅作用于示例，不查询或改动 Nylas。重新授权会提示原邮箱并验证返回的 grant 与原绑定一致。

删除邮箱连接前须输入对应邮箱地址。确认后撤销 Nylas 授权并停止该绑定的同步，不删除原邮箱里的邮件；本地归档保留，旧连接不可继续打开，不把重连后新签发的 grant 自动合并到旧归档。[Nylas 授权管理](https://developer.nylas.com/docs/dev-guide/best-practices/manage-grants/)

发件昵称和签名在下方「发件偏好」按邮箱设置，属于搞钱办本地配置，不会修改 Gmail、Outlook 或其他客户端里的发件偏好。
