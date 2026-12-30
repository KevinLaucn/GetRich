# GetRich 桌面客户端架构与发布规范

## 1. 目录与分层

- `app/desktop/core`（`getrich-desktop-core`）：跨平台桌面核心能力，包含双目录路径解析（`InstallRoot` + `DataRoot`）、Windows 注册表定位（`HKCU\Software\GetRich`）、目录权限/重叠/空间校验、旧版数据安全迁移、SQLite（WAL + FTS5 + 事务迁移 + 损坏重建 + 一致性备份）、系统安全凭据库（Windows Credential Manager / Keyring）、受限原生 HTTP 客户端（仅允许 `/api/*`）、同步状态机、桌面设置与通知去重。
- `app/desktop/updates`（`getrich-desktop-updates`）：跨平台在线更新状态机、可信更新源（HTTPS 白名单）与 SemVer 防降级校验。
- `app/desktop/windows/src-tauri`（`getrich-desktop-windows`）：Tauri 2 Windows 入口、受限 Capability、系统托盘、单实例、开机自启动、原生通知、自定义 NSIS 安装模板（`app/desktop/windows/installer/installer.nsi`）及安装钩子（`app/desktop/windows/installer/hooks.nsh`）。
- `app/frontend/src/lib/platform/`：唯一前端平台适配层，业务页面禁止直接引用 `@tauri-apps/*` 或 `__TAURI_INTERNALS__`。
- 桌面主窗口使用无系统标题栏的可调整大小窗口。登录、加载和工作台共用 `DesktopTitleBar`，拖动和双击交给 Tauri 的 `data-tauri-drag-region`，窗口按钮通过 `desktopWindow` 请求操作。关闭仍经过 Rust 的 `CloseRequested`，按用户设置退出或隐藏到托盘。网页版不挂载标题栏。
- 进入工作台后，客户端把主导航开关、后退和前进放到标题栏左侧。主导航开关与快捷键共用 `SidebarProvider`，历史按钮使用当前窗口的浏览记录。网页版保留侧栏原入口。

## 2. 双目录存储架构（程序与数据分离）

Windows 桌面端采用程序目录与数据目录分离的双目录存储模型，均使用 `currentUser` 用户级安装模式：

- `InstallRoot`（首次安装首选 `D:\Program Files (x86)\GetRich`，D 盘不是本地固定磁盘、属于系统保护目录或写入探测失败时回退至 `%LOCALAPPDATA%\GetRich`）：仅存放程序可执行文件与安装资源（`GetRich.exe`、`uninstall.exe`、`resources/`），实际运行以可执行文件所在目录为准。
- `DataRoot`（默认 `%LOCALAPPDATA%\GetRichData`）：存放客户端管理的持久化数据与运行文件：
  - `data/accounts/{scope}/cache.db`（WAL + FTS5）及 `attachments/`、`thumbnails/`、`snapshots/`
  - `data/metadata/`
  - `config/`（`servers.json`、`desktop-settings.json`、`window-state.json`）
  - `logs/`、`updates/`、`temp/`
  - `Mail Attachments/{日期}_{主题}_{短ID}/{原文件名}` 为用户主动保存的邮件原件。此目录与缓存分离，清缓存、退出账号、升级和常规卸载都不会移除。文件继承所在数据目录的访问权限，能访问该目录的系统用户可通过资源管理器直接读取。
- 重装和更新优先恢复原有安装目录和数据目录。首次安装的默认值不覆盖历史选择，交互式安装可分别修改，显式命令行 `/D=` 仍优先。
- **唯一持久化定位来源**：安装与客户端启动统一通过 `HKCU\Software\GetRich`（`InstallLocation`、`DataLocation`）读取和持久化双目录位置，禁止将数据目录定位记录保存在数据目录内部。
- **权限与安全边界校验**：安装时与首次启动均通过真实创建/写入/读取/重命名/删除探针校验读写权限，拒绝系统保护目录、盘符根目录、非法相对路径及两目录相同或互相嵌套。
- **旧版安全迁移、升级与卸载保护**：从早期“安装目录跟随式存储”升级时，由客户端 Rust 首次启动时唯一处理迁移；逐文件校验内容、可中断续跑且禁止覆盖不同内容，完成后才标记旧目录为 `*.migrated-backup`；自动更新与覆盖安装保留已配置的数据目录；卸载默认仅删除程序文件与快捷方式，完整保留 `DataRoot` 与 `DataLocation`，即使交互式卸载也不通过注册表路径递归删除用户文件。需要彻底清除时由用户核实目录后手动处理。迁移目录后可使用 `app/desktop/windows/installer/repair-install-location.ps1` 修复快捷方式与注册表。

## 3. 安全边界

- 会话 Cookie 等敏感凭据仅存放在系统安全凭据库（Windows Credential Manager），不以明文写入 SQLite 或 JSON。
- 远程服务器地址强制 HTTPS，仅 `localhost` / `127.0.0.1` 允许本地开发 HTTP。
- 桌面端不得直连服务端 PostgreSQL，权威数据仍归属服务端，兼容性通过 `GET /api/system/capabilities` 协商。
- 桌面邮件同步以邮箱范围内的归档 `cacheMessageId` 写入 SQLite；桌面快照的 `messageId` 和附件标识跨服务重启稳定，但每次操作仍须通过登录、邮箱及原始线程归属校验。SQLite v5 首次打开时重建旧邮件缓存、索引和邮件同步进度，保留草稿、待发操作以及非邮件缓存。发布时先升级服务端，再更新桌面端；离线邮件在重新联网同步后恢复。Gmail Native 与旧 Nylas API 不兼容，服务端切换时使用匹配的 Gmail 原生客户端，旧缓存不能授权新的邮箱身份。
- 历史范围只约束首次下载和增量新增本机缓存的邮件，不约束已缓存邮件的变更通知。已保留的旧邮件继续接收已读、标签及永久删除；更换历史范围时，从原有已提交水位补齐旧缓存变更，未缓存的范围外邮件不因增量而新增。范围滚动或更换不自动删除已有离线正文。服务端先按日期或变更游标选择有界消息键，再读取正文、附件和线程信息；删除墓碑不传输正文。
- 历史与增量同步的续页按时间和消息 ID 的组合键定位。桌面每页在同一事务内提交邮件和游标。展示统计在首个有变更的批次刷新，持续写入时每两秒最多刷新一次，当前任务结束或失败时补齐待刷新结果。汇总多个邮箱时，同名线程按邮箱分别计数。
- 「设置 → 数据与存储」的附件存储上限沿用 `attachmentCacheLimitMb`，默认 1024 MiB，最小 1 MiB。所有账号共用 DataRoot 配额。占用按实际文件长度统计，包含各账号原件缓存、缩略图、临时附件、未登记文件及 `Mail Attachments` 下的所有文件。普通下载或 ZIP 保存于这些目录外时不计入。写入在原生目录锁内先核算再落盘，优先释放清单中失效、过期的缓存，再跨账号按最后访问时间回收。降额、手动清缓存和授权变更都不删除长期文件。外部写入可使占用超过限额，此时显示超额并阻止新增，移出文件或提高额度后可重试。
- 邮件同步保存附件元数据。打开邮件后，进入可见区域的设计附件卡片按需请求派生缩略图，缓存为 `thumbnails/mail/th/{mailbox}/{asset}/{rev}/s320-v1.webp`。离线时可显示仍有效的本地缩略图。显式预览原图或下载时才会读取设计附件原件，具备稳定身份的原件可缓存为 `attachments/mail/att/{mailbox}/{asset}/{rev}.bin`，离线下载依赖有效原件副本。桌面完整 PDF 预览仍使用已鉴权的在线接口。
- 在线读邮件以服务端为准；离线时用权限范围内的已保存页或更新的 SQLite 投影。不同来源的分页游标不可混用。服务器明确删除的内容不会因离线而恢复；没有完成当前邮箱和历史范围同步时，空列表不能视为空邮箱。非按需模式在托盘后台继续同步，重新联网、收到新邮件或服务端同步出现更新时可提前刷新；下次周期检查兜底。重要、其他与归档视图暂只能离线读取之前缓存的服务端页面。
- SQLite v9 增加附件缓存独立清单、授权代次、墓碑、TTL/LRU 及二进制 IPC；旧客户端不请求 X-GetRich-Mail-Assets 时仍接收旧字段。SQLite v8 保留邮件、同步游标和待处理操作，仅一次性构建邮件元数据与逐封搜索索引。离线会话每页最多读取 15 封元数据，单页桥接响应不超过 384 KiB，正文由当前打开的邮件按需加载。索引按邮件更新，搜索结果按邮箱和当前会话合并；归并、拆分或标签更新不需要重建整条会话的正文索引。
- 通用本地搜索桥接（非邮件数据的 FTS 写入/读取）、聊天缓存表和待执行操作队列仍属于保留的基础兼容结构，目前没有通用搜索、离线聊天数据同步或离线操作重放的产品入口。不要将其视为已上线功能；现有邮件离线索引、数据库升级、保留记录及备份契约继续有效。清理缓存不删除待执行操作记录。
- 存储统计在后台阻塞线程执行，显示整个数据根的附件分项合计及当前账号数据库大小；SQLite 一致性热备份从已初始化的 SQLite 文件另开只读连接，不长期持有当前账号的连接 mutex。可重建缓存清理同样在后台执行，保留账号及同步提交栅栏。


### Windows 邮件附件文件夹

- 在邮件详情用附件卡片的「保存到会话文件夹」保存单件，用「保存会话附件」依次处理当前视图各页的普通附件，用「打开文件夹」进入资源管理器。原有单件下载与本封邮件 ZIP 保留。收信和阅读不自动导出。
- SQLite v10 的 `saved_mail_attachments` 以登录范围、邮箱和逻辑会话 ID 定位目录，未归并时使用原始线程 ID。首次保存取当前视图完整归档页中最早的邮件日期、显示主题和 16 位摘要。仅有缓存、分页失败或时间缺失时标为「日期未知」。重试优先复用清单中的目录，清单缺失时仅恢复唯一匹配的目录后缀。归并或拆分后按新会话保存，不搬动历史文件。切到原始线程时只导出该线程的附件。取件始终使用每封邮件的真实原始线程、消息与附件身份。
- 先核验长期副本的字节数和摘要，再查同一授权代次的原件缓存，缺失时才经受限的原件接口下载。缩略图和 CID 不参与。离线只能处理本机已有的邮件与原件，不能推断整个远端会话已保存。单件受 32 MiB、缓存配额和磁盘空间限制。部分失败可重试，成功的文件保留。
- 在同一数据根的临时附件目录内暂存，完成后以不覆盖的方式发布。同名不同内容追加序号，修改后的文件不被覆盖。目录拒绝符号链接及重解析点。文件名处理 Windows 保留名和路径长度，拒绝资源管理器快捷方式等危险名称。用户文件不随服务端删除或撤权自动清理。迁移请在退出客户端后整体复制 DataRoot，保留账号数据库和附件目录。仅更改 DataLocation 不会搬运旧文件。

### 桌面设备登录

- Windows 托盘常驻与登录期限独立。桌面登录将随机设备凭据保存在系统凭据库，服务器 PostgreSQL 只保存绑定当前密码校验配置的摘要。浏览器登录不发放设备凭据，会话仍为 8 小时。
- 桌面请求遇到服务端明确的会话过期，原生网络层串行续期并仅重试安全读取；不自动重放发信等写操作。设备凭据连续闲置 30 天、发放满 90 天、退出时被撤销或管理员凭据更换后，需要重新登录。
- 睡眠唤醒、联网或重开客户端后重新验证。临时网络错误不退出；仅用已经保存在本机的账号缓存，不在离线时授予管理员权限。Gmail 授权失效只影响邮箱连接。
- 新版客户端连接旧服务端时仍使用旧会话机制。上线新镜像及数据库迁移后，桌面端需重新登录一次才能获得设备凭据。

### 在线通知

Windows 原生桥在重新等待时取消前一条等待，继续处理已提交的申领。原生桥用应用标识检查 WinRT 通知设置，在后台线程提交，成功后才登记去重。系统拒绝时，当前会话在有效期内回到前台可补显一张脱敏卡片。系统接受请求仍可能受专注模式影响。点击正在显示的系统横幅会唤起主窗口。平台只回传事件 ID，当前会话仅能打开本机内存中与该 ID 对应的站内目标。重复点击和会话切换后的旧 ID 不触发导航。通知中心历史横幅的点击回调需单独实机验收。

Windows 客户端运行期间通过现有平台 HTTP 桥接[在线通知](contracts/README.md#在线通知)。窗口聚焦时显示工作台卡片，后台或托盘模式下申领成功才调用 `desktop_notify_native`。浏览器和客户端共用账号偏好，Windows 由系统管理权限，不申请浏览器授权或注册 Web Push。只有用户主动发送的测试通知允许在窗口聚焦时调用原生桥。退出进程后不会继续等待。

验收时用隔离 Chrome 的 `scripts/browser/settings-sections.mjs --desktop-account-only` 测试模拟桥接，另以真实 Windows 客户端验证系统权限、静音、托盘和与 Chrome 的同一事件互斥。系统管理应用身份和布局。

## 4. 本地开发预览（macOS / Windows）

在项目根目录运行：

- `npm run dev:desktop`（可选 `--devtools`）：自动检测并复用或启动 Vite HMR 开发服务（`http://127.0.0.1:4178`），通过 `tauri dev` 启动真实原生桌面窗口，支持前端 HMR 热更新与 Rust 源码改动自动重编译重启。
- 开发模式（仅 `debug_assertions`）会将 SQLite、配置与日志隔离写入 `.desktop-dev-data/`，不污染正式客户端数据，并禁止触发真实的安装包覆盖更新；正式 `release` 构建严格忽略任何开发覆盖环境变量。

## 5. 版本管理与自动发布

- 根目录 `VERSION` 为全局唯一产品版本来源，使用 `node scripts/release/sync-version.mjs <version>` 同步各端配置，使用 `node scripts/release/check-version-consistency.mjs` 校验一致性。
- 推送 `main` 前按 AGENTS.md 同步版本、CHANGELOG 及对应标签。`.github/workflows/desktop-windows.yml` 自动校验、编译和签名，通过后发布匹配 `vX.Y.Z` 的 Release。提交消息 `[docker-only]` 跳过 Windows 构建和稳定更新源。验证阶段生成的无签名安装包仅供验收。

- Windows 稳定更新清单使用 [GitHub Release HTTPS 地址](https://github.com/KevinLaucn/GetRich/releases/latest/download/latest.json)，安装包、签名、更新说明及准确源码和许可证均随同一正式 Release 发布，可匿名获取。当前客户端只接入 Stable：可自动检查并由用户确认下载安装；未实现的 Beta、自动下载和退出安装选项不在设置界面显示。预发行不标记为 Latest。
- CI 在草稿 Release 生成包含真实更新说明和固定版本链接的 latest.json，验证下载产物 SHA256 与本地签名安装包一致后才公开发布。Windows 不再重复上传到 R2；旧 R2 更新源客户端须手动下载并安装 GitHub 新版，现有 R2 文件不由代码删除。邮件等业务 R2 配置不受影响。
- 已装客户端如果仍使用私有 GitHub 更新源，须手动覆盖安装一次。沿用原安装目录和数据目录，不用先卸载。

## Windows 安装器与在线更新界面验收

- **账户 API 与客户端构建契约**：Web 的账户 API 构建标记不决定桌面能力；共享 `usesAccountApi` 同时识别正式 Web 与 Tauri 原生 HTTP 桥接。账户设置、首页、渠道、集成等仍遵循服务端身份、权限及配置状态；Web Push、浏览器 EventSource 和尚未实现原生流式传输的 Agent SSE 独立使用 `usesWebAccountApi`，不因为普通 HTTP 可用而错误开启。
- **原生同步响应边界**：桌面 Rust 只读取同步需要的账户 ID 和分页载荷，兼容服务端新增字段及既有本地缓存。账户列表缺失或包含非字符串/空 ID 时返回同步错误，不当作空邮箱；分页载荷的服务端时间必须是 RFC 3339，`hasMore` 为真时必须携带有效且未重复的游标对，验证失败不推进 SQLite 同步检查点。
- Windows 签名与无签名 Tauri 构建均通过 `beforeBuildCommand` 执行 `npm run build:desktop --workspace @getrich/frontend`（Vite desktop mode，默认真实数据且不嵌入演示验证器）。CI 在 Tauri 最后一次生成 `dist` 后运行 `node scripts/browser/settings-sections.mjs --desktop-account-only`，模拟原生桥接验收服务端偏好回显、一次写入、重载后的持久化、管理员/普通成员权限、读取失败禁用及无错误 Web SSE；该测试不能替代安装后的真实 WebView 验收。 隔离 Chromium 启动由共享测试工具负责，使用独立临时配置、回环 DevTools 页面与 WebSocket 握手确认就绪；启动失败保留可执行文件、进程状态、耗时及 stderr，不能跳过验收。 页面导航和刷新必须确认新文档及 DOM 就绪后再执行断言，避免读取旧页面或未生成的正文。签名产物先保存到 GitHub 草稿 Release，完成最终浏览器及校验和验收后才公开发布。

- 安装器外层和安装进度使用 `installer/brand-ui.rc` 的 NSIS 原生窗口资源，保留 NSIS 的原生控制 ID、系统窗口管理和真实安装进度；不再依赖 MUI 的旧向导内容区。
- `npm run desktop:prepare-installer` 在 Windows SDK / MSVC 环境从 `theme.css` 和共用品牌 PNG 生成位图、颜色宏和资源 PE；Tauri 构建前自动执行。生成目录不纳入 Git。跨平台可运行 `node scripts/release/prepare-installer-ui.mjs --assets-only` 验证品牌资源，无需 Windows SDK。
- Desktop / Windows Client 仅由推送到 `main` 触发。PR 和其他分支不构建，带 `[docker-only]` 的提交仍跳过 Windows。验证阶段先构建无签名 NSIS 安装包，运行真实安装器，检查窗口、主按钮与两行目录，截图存放于 `getrich-installer-screenshots`。验证通过后再构建并发布正式签名包。
- 在 Windows 10/11 的 100%、125%、150% DPI 下验证：启动时在当前显示器工作区居中，以 500 × 480 逻辑像素显示品牌窗口，标题栏和底部共用渐变背景。点击“选择安装位置”展开两个 268 × 30 的目录框，浏览选择父目录时自动补齐 `GetRich` 和 `GetRichData`，同名末级目录不重复追加，手动输入按最终路径处理；可键入和浏览；空、相对、系统保护、无写入权限以及互相嵌套的目录错误显示在对应输入下方；安装进度由 NSIS 驱动；成功后可以打开客户端。运行卸载时保留默认数据保护行为。
- 使用两个真实签名版本验证在线更新：应用内显示最新版本及实际发布说明；下载已知总量时仅展示实际字节百分比，未知总量或校验时展示处理中；被动更新安装器不询问目录、沿用注册表中的两处路径，更新完成由安装器重新启动客户端；检查数据库、配置和凭据未被移除。断网、签名不匹配以及版本发生变化时应停留在可恢复状态，不展示虚假成功。
