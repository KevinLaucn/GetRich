# Changelog

All notable changes to GetRich (搞钱办) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.31] - 2026-12-22

### 修复

- 修复 Rust 后端 `cargo fmt` 格式与 `clippy::too_many_arguments` 静态检查警告，确保 CI 流水线与生产镜像正常构建。

## [0.1.30] - 2026-12-22

### 新增

- 新增 `0073_mail_list_pagination_perf.sql` 与 `0074_mail_folder_roles_read_and_crm_perf.sql` 数据库迁移：优化大邮箱「全部邮件」两段式分页性能，新增本地文件夹角色快照读取函数与 CRM 邮件覆盖索引。
- 邮件打开追踪像素支持同域 `/mail-open/<token>.png` 路径分流与本地开发环境变量校验，并新增 ReUI 文件类型图标组件。

### 改善

- 邮件发送、收件对账与 Nylas 目录发现全面解耦与缓存化：
  - 发件确认后将「归档 / 恢复收件箱」拆分为独立持久化的 `mail.send_followup` 收尾任务，避免慢归档或单封失败阻塞后续健康邮件发送，并补充发送记录分页与真实归档状态核验。
  - 收件对账新增单封异常正文隔离与指数退避重试（`badBodies`），防止坏邮件拖垮整箱增量扫库，同时防止打开正文旧请求覆盖已删除/已读/移动状态。
  - `NylasClient` 新增按 `(application_id, region, grant_id)` 隔离的文件夹角色缓存与并发单飞合并（`FolderRoleCache`），大幅减少重复 `folders` API 调用并在 429/缺项下保持安全降级。
- 邮件草稿与交互简化为纯本地草稿模式，补全草稿箱顶部标题、未读/数量角标、删除版本校验与异步列表操作回滚提示；列表归档/删除等操作即时更新并等待服务端确认后提示。

### 修复

- 修复 CRM 往来邮件与附件查询（`list_contact_mail` / `list_files`）的列名与工作区过滤缺陷，改为两段式分页并增加 5000ms 语句超时保护；修复 CRM 翻页重复、AI 会话串台、Chat 通知跳转与重试、运费试算公开价被协议价吞没、待办看板「今天到期」筛选与跨时区编辑日期偏移、桌面端清理缓存后旧检查点覆盖及更新失败恢复逻辑。
- 修复回复可能误填自己邮箱别名、转发 URL 编码 CID 图片与 0/2 字节附件校验、工作流关闭邮件跟踪兼容性、健康告警状态同步以及 Windows 桌面端并发发布取消组冲突。

## [0.1.29] - 2026-12-22

### 新增

- 收件箱列表行右侧悬浮操作区新增快捷「完成（归档）」按钮（`✓`），与详情页顶部工具栏完成按钮及快捷键 `E` 统一对齐，点击即刻将邮件移出收件箱并归入「已归档」。

### 改善

- 邮件撰写与回复改为后台异步提交：点击发送完成本地幂等快照落盘后立即关闭编辑弹窗，通过右下角通知实时展示发送进度与撤销/异常恢复入口，不再阻塞邮件工作区操作。
- 主动回复已归档邮件（未勾选“回复后归档”）发送成功后，后台自动保留原有标签并将原会话恢复到收件箱，同步更新本地数据库归档状态。

## [0.1.28] - 2026-12-22

### 新增

- 建立公共通知基础设施 [notifications](app/frontend/src/components/common/notifications/index.ts)，统一右下角通知卡片布局、状态色调、展示时长、去重聚合与平滑堆叠动画，并移除旧版 `WorkspaceNotification.tsx`。
- 邮件工作区支持悬浮显示单选勾选框、`Ctrl+A` / `Esc` 快捷选择与批量操作栏。
- 新增 `0070_mail_health_summary.sql`、`0071_mail_all_exclude_junk.sql` 与 `0072_mail_junk_trash_unread_counts.sql` 数据库迁移，补全邮件服务健康摘要、所有邮件排除垃圾邮件及垃圾/废纸篓未读数统计。

### 改善

- 邮件详情页默认展开最新一封邮件，外链图片采用平滑淡入与等高占位，减少阅读布局跳动。
- 邮件打开追踪像素支持复用现有 APP 域名同域 `/mail-open/{file}` 路径。
- 邮件回复历史引用序列化保留 `gmail_quote` 与 `gmail_attr` 语义容器，提升跨客户端折叠兼容性。

### 修复

- 修复邮件列表行勾选/悬浮态圆角被底部间距边框挤压变形的样式问题。
- 收敛邮件已读状态缓存同步函数 `syncMailThreadUnreadCache` 并补充回归测试，修复自动/手动标已读后列表与侧栏未读计数未同步刷新的问题。
- 修复健康告警在前台认领、通知点击跳转路由、免打扰抑制、首页邮箱列表首次为空后的轮询恢复及桌面离线缓存排除垃圾邮件等问题。

## [0.1.27] - 2026-12-21

### 改善

- 「所有邮件」显示已同步的非删除会话，包含已归档、已发送和垃圾邮件。不含废纸篓及已删除记录；同一会话有部分邮件被删除时，保留其余邮件。
- 「重要」和「所有邮件」的侧栏数字与实际列表一致，合并会话只计一条，并保留旧客户端取原生收件箱数字的接口。
- 在同一个「已发送」列表及侧栏标识明确失败。退信只标记准确匹配的会话，未确认结果不会标成发送失败，不触发重发。

### 部署

- 新增 PostgreSQL 迁移 `0069_mail_sidebar_views.sql`。Windows 本地邮件缓存升级至 v6，保留下载正文、同步进度和待执行操作。

## [0.1.26] - 2026-12-21

### 修复

- 在已迁移的隔离 PostgreSQL 和本地 Nylas 模拟服务中验证停用逻辑：新发送请求返回拒绝，不新增任务；已受理请求重复提交仍可查询原任务，不再次调用 Nylas。应用行为和数据库结构不变。

### 发布

- 仅发布服务端 Linux AMD64 镜像。Windows 安装包和在线更新源继续使用 v0.1.25。

## [0.1.25] - 2026-12-21

### 新增

- 增加跨设备发送记录，区分待确认、服务商已受理和退信；晚到的退信会重新出现在记录中。
- 草稿保留本地编辑副本并同步 Nylas；回复草稿可回到原线程继续编辑。

### 修复

- 回复引用与转发正文使用原邮件信息；转发显示英文 From、Date、Subject、To，并保留原附件。邮箱签名与默认发送设置可一起保存。
- 防止同一草稿从多个窗口重复提交。发送结果不明时先核对已发送副本，不盲目重发；归档只处理服务商确认的邮件，不隐藏同线程新收到的回复。
- 修复 Windows 邮件列表重复与增量同步边界；打开邮件只标记实际读到的消息，并保留外部图片加载保护。
- 改善邮件图片和附件预览，包含受限的 TIFF 解码与缩略图加载。

### 部署

- 新增数据库迁移 `0054`–`0068`；Windows 列表修复需搭配新版服务端。接收 Nylas 退信需订阅 `message.bounce_detected`。

## [0.1.24] - 2026-12-20

### 新增

- **邮件 AI 翻译接入系统 AI 基础服务**：移除独立的「AI 翻译（OpenAI）」服务配置与路由，邮件设置中的 AI 翻译直接自动识别系统当前已连接的 AI 服务商与可用模型（支持 OpenAI Codex、Gemini 等多供应商），支持手动指定模型或自动跟随系统默认模型，并新增数据库迁移 `0053_mail_translation_ai_model.sql`。

### 改善

- **服务连接列表与弹窗规范化**：「全部连接」标签页优先展示已连接的服务集成；统一所有集成配置弹窗的头部标题、品牌标识与底部栏布局，复用公共组件 `IntegrationDialogIdentity` 与 `integrationDialogFooter`。
- **全局复用密钥显隐组件与表单防误填**：抽离公共 `IntegrationSecretInput` 组件，统一在所有集成配置弹窗的密钥框右侧常驻眼睛显隐按钮，并在草稿清空时自动复位掩码态；统一覆盖浏览器自动填充淡蓝色背景为柔和灰色，修复设置搜索框及第三方服务表单被密码管理器误填管理员账号的问题；统一全站输入框聚焦描边为保留原色并加粗。

### 部署

- 本版新增数据库迁移 `0053_mail_translation_ai_model.sql`。

## [0.1.23] - 2026-12-20

### 修复

- 统一全量 Rust 代码 `cargo fmt` 格式，确保服务端 Docker 镜像构建与桌面端打包流水线通过格式门禁校验；功能与数据库结构与 `v0.1.22` 一致。

## [0.1.22] - 2026-12-20

### 新增

- **邮件内部逻辑会话归并系统（Logical Mail Conversation）**：新增数据库迁移 `0052_mail_conversations.sql` 与独立逻辑会话层，回复邮件修改 Subject 产生新线程时自动归并至同一内部会话（支持发送意图记录、回执缺失 `thread_id` 补偿与防旧回执重连），严守原始邮件与上游对账隔离。
- **可逆管理与多端同步**：详情页联系人行右侧新增归并状态入口与管理浮层（查看原始线程、返回完整会话、手动归并搜索弹窗、解除单线程关联、拆分会话、修改内部自定义标题），并同步扩展桌面端 SQLite 缓存与增量投影。

### 改善

- **邮件正文独立文档渲染与原始样式保真**：阅读器 Shadow DOM 启用 `all: initial` 与 `color-scheme: light` 彻底隔离宿主样式及暗黑模式文字渗透；改用惰性 `DOMParser` 解析完整 HTML 文档，保留 `<body>` 与 `<head><style>` 样式、传统排版属性及现代 Flex/Grid/渐变布局；纯文本邮件纳入 Shadow DOM 独立渲染，历史引用保留原根样式上下文。

### 部署

- 本版新增数据库迁移 `0052_mail_conversations.sql`，并包含桌面端 SQLite 本地缓存 Schema v3 自动升级。

## [0.1.21] - 2026-12-19

### 修复

- 修正新版 Clippy 对 IPv6 地址校验的报错，保留现有地址拦截边界。
- 固定 Docker、Windows 和本地预检的 Rust 版本，并校验实际调用的 Cargo、Rust 和 Clippy，避免 PATH 误选旧检查器。
- 直接推送 main 也会先构建并检查 Windows 安装程序，再进入正式打包。不新增数据库迁移。

## [0.1.20] - 2026-12-19

### 修复

- 修正邮件归档预加载的查询校验写法，使其通过新版 Rust Clippy；归档读取与分页游标的互斥规则不变。本版重新构建服务端镜像，不新增数据库迁移。

## [0.1.19] - 2026-12-19

### 新增

- 邮件设置新增手动／自动翻译、目标语言以及 Google Translate 和独立 OpenAI 翻译服务。自动模式仅为开启后收到的新来信准备译文，打开邮件始终先显示原文。
- 将译文保存到数据库。限流和临时故障按上限退避，支持手动重译；新结果成功前保留同一封邮件上次成功的译文。
- 增加 Amazon SP-API、Amazon Ads、Etsy、Medusa 的服务连接和只读验证，以及 FedEx、UPS、云途运费试查。

### 改善

- 邮件长正文准备好后一次展开，图片尺寸已知时预留空间；后台预热只读本地归档，不标记已读或加载附件。
- 统一工作区标签、列表标题和弹窗公共样式；同步中只显示一个进度状态，停用自动同步仍可查看上次同步时间。

### 部署

- 新版本使用迁移 0047–0051，沿用现有 PostgreSQL 持久化数据。OpenAI 翻译需要独立 API Key，默认不自动翻译邮件。

## [0.1.18] - 2026-12-19

### 修复
- 待办、客户关联记录与招财 AI 使用各自声明的查询参数，不再被共用鉴权误拒；登录和同源限制不变。
- 客户记录和客户关联待办按已登录账号归属，并与待办中心使用同一份持久化数据。
- 桌面端真实数据模式从服务端读取和保存待办；服务不可用时明确显示失败，不替换成演示任务。

### 构建
- 镜像验收前回收 CI 宿主机临时 Cargo 产物并记录磁盘用量，保留全部 PostgreSQL、登录和 HTTPS 验收。

## [0.1.17] - 2026-12-19

### 新增
- 客户中心支持多渠道身份、联系人及公司详情；CRM 待办与任务中心共用服务端数据。
- 待办支持提醒和关联记录；例行任务保留界面预览，暂不执行自动化。
- Web 招财 AI 接入 Codex，支持流式回复、取消及会话历史分页；桌面端暂不支持在线流式回复。

### 修复
- 桌面端支持设备会话续期，离线不再直接退出；主动退出会撤销设备会话。
- 修复桌面附件二进制传输、明确失权后的缓存清理，以及邮件与 CRM 附件上传的请求体限制。

### 部署
- 新增迁移 0043–0046，并为容器中的 Codex 状态使用专用持久卷。

## [0.1.16] - 2026-12-18

### 修复
- 版本同步同时更新 Cargo 和 npm 锁文件；CI 在构建前检查版本一致性，并禁止 OpenAPI 生成悄悄更新 Cargo 锁文件。

### 部署
- 生产镜像仅发布 `linux/amd64`，保留发布前验收、版本标签和镜像摘要；Windows 构建及本机 ARM64 开发流程不变。

## [0.1.15] - 2026-12-18

### 修复
- 集成状态持久化改按各服务各自的 `checkedAt` 检查时间恢复与过期判定，避免并发探针重载时跳过未完成检查（#14）。
- 收到跨标签页退出或会话清理广播时同步重置集成连接状态与邮箱目录，并拦截旧代次的迟到写回（#18）。
- 恢复邮箱目录缓存时执行契约结构校验，结构损坏自动丢弃并重新拉取收件箱（#20）。
- 仅开启聊天通知时保留前台 SSE 通知连接与确认，停用邮件通知预览轮询（#21）。
- CRM 客户编辑器保存前校验记录是否已被其他标签页更新，防止旧表单覆盖备注并保留未提交输入（#17）。

### 性能优化
- 缓存工作台和客户页 `crmRows` 索引构建与关联计数，保持原有排序与重名语义（#16）。

### 测试与回归
- 修复 `scripts/browser/crm-settings.mjs` 的登录 `fetch` 拦截以兼容 `Request`、`URL` 与字符串，并支持 `GETRICH_PREVIEW_URL` 隔离端口验证。
- 恢复并完善客户详情抽屉关闭动画（#15）、发信后收件箱自动重读与手动刷新（#19）、本地草稿自动保存与账号隔离（#22）及通知重连去重不重复响铃（#23）等浏览器回归用例。

## [0.1.14] - 2026-12-18

### 修复
- 打开未读线程并显示详情后自动标为已读，列表同步移除圆点和加粗；手动标为未读不被当前阅读覆盖，更新失败时恢复状态并提示。

## [0.1.13] - 2026-12-18

### Fixed
- Windows 自动更新切换到 Cloudflare R2，不再需要 GitHub 登录。版本化签名安装包通过匿名下载校验后再发布更新清单。

## [0.1.12] - 2026-12-18

### 修复
- 邮件详情沿用 Macro 的 240ms 展开／收起节奏。慢网正文或内嵌图片随后加载时不重复播放，系统减少动态效果时即时切换。
- 按单封邮件的已发送记录判断图片策略：已发邮件正常显示图片，不触发自己的跟踪像素；收到的邮件仅在询问模式且确有外链图片被阻止时显示操作。图片加载失败在原位置提示。
- 部署时随镜像执行迁移 `0042_mail_reader_sent.sql`。没有数据重置或重新同步要求。

## [0.1.11] - 2026-12-17

### Fixed
- 合并 PR #10：跨标签页接收退出登录或会话清理广播时复用 `clearSessionQueryCache(false, false)`，作废旧会话代次并清理视图状态，阻止迟到请求写回缓存。
- 合并 PR #11：在 `useSocialInbox` 中按账号作用域记忆查询键与刷新回调，避免反复切换会话时取消或推迟聊天收件箱轮询。
- 合并 PR #12：邮箱目录读取失败时仅将 `mail_not_connected` 视为空列表，其余异常保留重试入口并避免错误缓存空列表；鉴权失效或停用时按作用域与代次清理对应持久化缓存。
- 合并 PR #13：修复 `scripts/browser/mail-query-cache-and-send.mjs` 在 `--mail-preferences` 重载期间因已取消的 `notification-preview` 请求导致 CDP 拦截报错的问题。

## [0.1.10] - 2026-12-17

### Added
- 合并 PR #8：引入 NSIS `ChangeUI` 原生品牌窗口资源（`brand-window.cpp`、`brand-ui.rc`、`prepare-installer-ui.mjs`、`directory-paths.nsh`），在安装程序构建阶段生成品牌图标与 `theme.css` 七色渐变背景，彻底去除传统 MUI 页眉页脚与内容裁切问题。
- 新增安装目录校验测试与 Windows 安装窗口检查脚本（`scripts/tests/desktop-installer-ui.test.mjs`、`scripts/release/check-installer-window.ps1`）。

### Fixed
- 修复桌面端在关闭自动检查后仍按小时定时触发检查、并发检查/下载互相覆盖及候选版本变更未经确认的问题，并保留左下角更新按钮与设置页统一更新入口。

## [0.1.9] - 2026-12-17

### Fixed
- 修复 `app/desktop/core/src/paths.rs` 中 `rejects_overlapping_or_protected_paths` 单元测试在 Windows 平台下对根路径 `C:\` 与 `/` 判定差异导致的断言失败。

## [0.1.8] - 2026-12-17

### Added
- Windows 桌面客户端全面接入品牌 LOGO 图标资源（安装包、窗口、任务栏及快捷方式）。
- 改造 Windows 安装程序为极简品牌化单窗口界面（`installer.nsi` + `hooks.nsh`），支持独立选择 `InstallRoot`（程序目录）与 `DataRoot`（数据存储目录），通过 `HKCU\Software\GetRich`（`InstallLocation` / `DataLocation`）持久化定位，并实现真实读写/重命名/删除权限、目录重叠与磁盘空间校验。
- 新增桌面客户端左下角条件更新按钮，仅在存在可用更新或更新进行中时显示，联动统一的极简品牌化更新弹窗。
- 新增数据库迁移 `0041_inbox_visible_total_threads.sql`，将左侧「所有邮件」统计口径对齐为按 `thread_id` 去重后的原生收件箱会话数。

### Changed
- 重构 `DesktopPaths` 为程序与数据分离的双目录存储架构，支持从旧版安装目录跟随式数据一次性安全迁移（先复制校验再标记备份），默认卸载完整保留数据存储目录。
- 修复桌面端在线更新 `found.download` 与 `found.install` 交接时序，支持实时下载进度事件推送、后台下载、签名校验后安全停同步与释放 SQLite 句柄，以及无安装向导自动覆盖重启。

## [0.1.7] - 2026-12-17

### Added
- 回复邮件可以选择「发送」或「发送并归档」，默认动作可在邮件设置中更改。

### Changed
- Gmail「重要」和「其他」仅覆盖原生收件箱，「所有邮件」显示原生收件箱的已读及未读邮件。

### Fixed
- 修复邮件偏好无法读取和保存的问题。
- Gmail 归档只移除收件箱标签并保留其他标签；回复发出但归档失败时单独提示，不会重复发送。

## [0.1.6] - 2026-12-17

### Fixed
- 同步更新 `Cargo.lock` 中的桌面端 crate 版本记录至 `0.1.6`，修复 CI 执行 `cargo test --locked` 时因锁文件版本未同步导致的失败。

## [0.1.5] - 2026-12-17

### Fixed
- 修复桌面端 `app/desktop/windows/src-tauri/src/lib.rs` 在 Windows 目标下触发 `clippy::default-constructed-unit-structs` 报错的问题，同时保持 macOS 开发预览编译兼容。

## [0.1.4] - 2026-12-17

### Fixed
- 修复 `scripts/check-api-contracts.mjs` 在 Windows 环境下因反斜杠路径分隔符导致误报生成 SDK `fetch` 校验失败的问题。

### Changed
- 规范 GitHub Actions 工作流名称为 `Server / Docker Image` 与 `Desktop / Windows Client`。

## [0.1.3] - 2026-12-17

### Added
- 新增数据库迁移 `0038_mail_list_page_size_50.sql`，将本地归档邮件列表分页条数由 15 提升至 50。

### Changed
- 统一邮件与 Chat 列表空状态展示（`ListEmpty`、`LiveMailWorkspace`、`ChatWorkspace`），接入居中托盘插画与语义化空态文案。
- 同步将邮件后端分页路由与 Nylas 线程列表请求的默认单页条数调整为 50，减少首屏二次加载。
- 调整 GitHub Actions 工作流（`docker-image.yml`、`desktop-windows.yml`）仅监听 `main` 分支，开启新推送自动取消旧构建，并在构建通过后按 `VERSION` 自动打标签与发布。

## [0.1.2] - 2026-12-17

### Added
- 仓库 `AGENTS.md` 新增「每次推送强制迭代版本号与发布说明」工程约束。

### Changed
- 重写根目录 `README.md`，全面梳理 GetRich（搞钱办）核心业务功能（邮件、社媒收件箱、CRM、经营看板、右侧上下文面板与招财 AI、Windows 桌面端）及最新技术架构与命令索引。

## [0.1.1] - 2026-12-17

### Added
- Windows desktop client infrastructure built on Tauri 2 (`app/desktop/core`, `app/desktop/updates`, `app/desktop/windows`).
- Install-directory-anchored SQLite persistence (`data/accounts/{scope}/cache.db`) with WAL mode, FTS5 search, integrity checks, and consistent backup.
- Unified frontend platform adapter (`app/frontend/src/lib/platform`), desktop server connection/login flow, desktop settings tabs, and ReUI auto-updater dialog.
- Global `VERSION` source of truth, `scripts/release/` tooling, NSIS upgrade/uninstall data protection hooks, and automated Windows x64 GitHub Actions release workflow.
- Server compatibility discovery endpoint `GET /api/system/capabilities`.

## [0.1.0] - 2026-12-16

### Added
- Initial GetRich full-stack commerce & workspace baseline (React + TypeScript + ReUI + Rust/Axum + PostgreSQL).
