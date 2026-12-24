# Gmail Native 第五轮核心可用性验收（2026-12-25）

> 历史专项审查记录：用于追溯当次基准和证据，不代表当前 MAIN 状态。现行运行说明和发布验收见 [Gmail 邮箱接入](gmail-mail.md) / [验收指南](gmail-migration-acceptance.md)。

基准：migration/gmail-native / d626acc7b75f3c1b1e83339fabf09e83911b6a21。
范围：本轮用户提供的专项审查及实际复审发现问题。不操作真实 Gmail、生产数据或 OAuth 配置。

## 已确认的根因及修复

| 问题 | 根因 | 责任层修复与验收 |
| --- | --- | --- |
| 确定拒绝被当成未知 | 错误码白名单无法证明原 requestKey 从未被接纳；重放时云草稿可能已消失 | 协议 4 在原唯一键上持久化、核验作用域的 cancelled/not_admitted tombstone 后才返回明确拒绝证明，回显 requestKey；已接纳同一请求按不可变请求摘要恢复原任务。旧协议不返回新字段。实际路由与 PG 验证明确拒绝、重复、跨邮箱和迟到请求。 |
| 不存在任务一直轮询 | 低频对账无终止条件，单次 404 不能证明发送未入队 | 连续三次精确 404 后才尝试既有原子释放；成功后恢复草稿，失败/未知进入人工状态查询，不再无限无条件轮询，保留原键。已有 jobId 不允许自动释放。Fake clock 与 Chrome 验证。 |
| 草稿已保留但列表不可见（独立 Chrome 发现） | 新建编辑器使用 temporary 标记，发送 checkpoint 仍继承标记 | 成功保存发送意图时正式晋升，释放/恢复使用原草稿与准确版本 CAS；旧 temporary pending 索引也可见。普通新建未发送仍为临时，不改变产品保存规则。Chrome 验证精确 IndexedDB 原文及可编辑/只读状态。 |
| 离线补偿通知被30分钟规则过滤 | 实时通知时间窗口未区分 History 已知的新增证据及迟到补偿 | 保留正常30分钟窗口，以已持久成功 History 时间或首次扫描基线判定故障期间真实新增；延迟恢复意图及去重持久化；不足4封单独通知，4封及以上按邮箱汇总。仅活动未读 inbox；回填历史、发件、草稿、垃圾、删除及 DSN 保持静默。入库与记录同事务，汇总与已处理标记同事务，删除事件后重放也不重复通知，完成后清除临时预览字段。 |
| 错误文案不一致 | 多处分支单独推断并假设草稿保存成功 | 共享 presentation 函数；根据权威状态区分终止失败、等待恢复、提交未知、已受理归档中；只有正确草稿持久化证据才提示已保留。确认 auth 失败且恢复成功提供现有重新授权入口。待发送重试返回具体错误，已越过提交边界的 pending 显示未知，不允许重发。 |
| 上轮 Docker 恢复烟测没进入实际测试 | Runner 没有未固定镜像 node:22-bookworm | 复用 Dockerfile 中固定 digest 的 Node fixture，缺失时拉取；不弱化故障注入及断言。上轮 HTTPS OAuth 已通过，Windows 已成功。本轮新的完整容器验收需 CI。 |

迁移：0127_gmail_recovery_notices.sql；新增独立通知 receipt/恢复 cutoff，不修改已发布 0126 或更早迁移；不删除账户或真实邮件。

## 发送状态机

| 可核实状态 | 已入队？ | 是否可能提交 Gmail？ | 后台行为 | 用户是否可重新发送 | 本地草稿与提示 |
| --- | --- | --- | --- | --- | --- |
| 表单/本地保存失败，根本没调用 POST | 否 | 否 | 无 | 修正后可手动发送 | 不伪称草稿已保存 |
| 原子 tombstone + 匹配 requestKey 的明确拒绝 | 否，且迟到请求被阻止 | 否 | 停止该确认 | 恢复后手动确认 | 清旧 intent，保留可编辑原件；按原因提示 |
| HTTP/网络/响应格式异常，没有服务端证明 | 不明 | 不明 | 查原键，有界缺失后原子释放，否则只读人工状态 | 否 | 保留原键、附件及只读 checkpoint |
| 已入队，确定尚未提交，服务可恢复 | 是 | 当前否 | 原任务重试；不新建发送 | 否 | 等待恢复，显示限流/数据库/授权刷新原因 |
| 已入队，提交前明确终止 | 是 | 否 | 不自动复发 | 用户核对恢复草稿后可 | 只有保存成功才说草稿已保留 |
| 经过提交栅栏、响应未知 | 是 | 是 | 仅查证及对账 | 否 | 待确认，无再次发送操作 |
| Gmail 已接受、归档未确认 | 是 | 是 | 独立归档/存档任务 | 否 | 发送已受理，归档中/失败时说明 |
| 已确认成功 | 是 | 是 | 原任务终止、更新 UI | 否 | 匹配原 intent 的草稿清理；不覆盖其他邮件 |
| 服务器确认撤销 | 是或 tombstone | 否 | 停止原任务 | 用户确认恢复草稿后可 | 按实际草稿保存结果提示 |

## 实际测试证据（隔离环境）

- Rust 固定工具链 1.100.1：App + bootstrap 编译、server all-target Clippy；OpenAPI/生成 SDK 173 个校验器，TypeScript、架构检查、生产 Web 构建。
- Redis 实例隔离：13 infrastructure、24 integration、41 server 单元测试通过（1 unrelated ignored）；另有新的 send state projection 单元测试。桌面 core 28 项通过，包含 HTTP 真正传递协议4、阻止重复写入。
- PostgreSQL16：真实隔离数据库 127 份迁移、新库、0042→127 升级、旧账本、重跑及 checksum 拒绝；既有 39 项 SQL 烟测、6 项数据库任务回归。20 项 Gmail 模拟 HTTP + 实际 PostgreSQL E2E 通过（7 send/router/actions；7 incoming；4 OAuth/identity；1 scan guard；1 Watch）。
- 单独补跑两小时离线20封新邮件：一次临时503后修复成功，20封合为一条恢复通知，另一实时新信单独通知；更老历史不通知；重放及模拟进程重启、清除事件后不重复产生通知。小批2封独立通知。
- Mac 实际隔离 Chromium：普通发信/撤销、30秒后台自动对账、checkpoint恢复、协议4明确拒绝（精确一 POST、恢复原文、旧 key 清除并可编辑）、普通 HTTP401（精确一 POST、保持原 key/正文、只读状态，人工查看只 GET）。原有场景保留；新增四项纳入 CI 核心门禁。
- 模拟 Gmail 调用次数：真实路由重复请求/恢复场景总共一有效 POST；不确定 500 后继续查证没有新增 POST；授权代次变更、数据库中断、草稿403/404为零 POST；401预检只刷新一次，携带新 token 提交一次；Gmail Submit 的明确401只有一次受控重试（两次 HTTP，不等于两次有效送达）；浏览器待确认测试一次 POST、两次 GET。未用真实邮箱发件。

### 对应验收场景覆盖说明

以下 PASS 均限于本轮模拟/隔离的可核实行为，不等于真实 Gmail 投递成功。NOT RUN 表示未逐项进行该特定组合（其中部分已有共享机制的其它测试）。

| 场景 | 结果 | 证据/边界 |
| --- | --- | --- |
| T01 正常文本发件 | PASS | 路由/发送 Mock 与实际 PG |
| T02 缺少发件 scope | PASS | 真实路由 read-only OAuth 拒绝、持久证明 |
| T03 草稿401刷新成功 | PASS | 具体场景一次刷新、一次提交 |
| T04 草稿401刷新失败 | NOT RUN | 已测试明确 OAuth 错误的分类及拒绝；未单独注入 refresh 失败组合 |
| T05 草稿403 | PASS | Mock 403 零 POST |
| T06 草稿404 | PASS | Mock 404 零 POST |
| T07 草稿版本变化 | PASS | 已有草稿版本与不可变 MIME 回归 |
| T08 草稿缺必要字段 | NOT RUN | 有明确 invalid_response 处理、单测分类；未独立 Mock HTTP 畸形草稿 |
| T09 提交前 DB 不可用 | PASS | 关闭独立 PgPool、实际任务保留，零 POST |
| T10 授权在队列期间变化 | PASS | PG 身份栅栏及代次回归 |
| T11 重复点击/提交 | PASS | 请求唯一键及相同摘要 replay、一次实际 Mock POST |
| T12 入队响应丢失 | PASS | 重复请求恢复已接纳 job，Chrome checkpoint |
| T13 提交超时/不确定 | PASS | Mock 500 只读 SENT 对账，未新增 POST |
| T14 接受后 Worker 崩溃 | NOT RUN | PG lease/提交栅栏恢复测试通过；新版实际容器 kill 尚待 CI |
| T15 第一次404后可见 | PASS | Fake clock，单404绝不释放 |
| T16 无任务原子释放 | PASS | 真实 Chrome checkpoint + PG tombstone |
| T17 迟到 POST | PASS | PG唯一键竞争及真实路由迟到重放 |
| T18 90秒后确认 | PASS | Fake clock阈值、实际Chrome 30秒后台确认 |
| T19 已发但归档未完成 | PASS | 现有归档状态及客户端只读确认回归 |
| T20 多次查看状态 | PASS | 实际 Chrome 只 GET，无新 POST |
| T21 多附件发送失败恢复 | NOT RUN | 共同持久化原件及实际正文恢复通过，未逐项测多附件文件字节 |
| T22 回复失败原线程/引用 | NOT RUN | 原spec+版本 CAS 保留，未单独做该完整交互组合 |
| T23 A失败同时编辑B | NOT RUN | 源码同 requestKey 条件更新、已有CAS；未独立 Chrome 复现 A/B 编辑器并发 |
| T24 发送失败后刷新恢复 | PASS | Chrome checkpoint 启动恢复 |
| T25 切换邮箱/会话 | PASS | Fake clock代次失效、作用域回归；实际Windows多邮箱待验收 |
| T26 重新授权后恢复草稿 | NOT RUN | 真实 Chrome 授权入口和可编辑草稿通过，未连真实 Google OAuth |
| T27 本地草稿保存失败 | NOT RUN | 明确无保存证据时文案单测，未注入 IndexedDB 写入失败 |
| T28 首次历史绑定 | PASS | 首次回填和过旧导入静默 |
| T29 实时新增 | PASS | Mock 实时入库且一条通知 |
| T30 新信503补偿 | PASS | 真实PG、Mock修复 |
| T31 超30分钟的延迟补偿 | PASS | 90分钟前有History证据的新信、503后成功 |
| T32 离线2h收20封 | PASS | 一条20封恢复汇总，另有正常实时一封 |
| T33 重复Pub/Sub | PASS | 现有重复队列幂等 |
| T34 重复History | PASS | 事件及持久 receipts 去重 |
| T35 回填与增量重叠 | PASS | bootstrap live lane + overlap notice E2E |
| T36 补偿后进程重启 | PASS | 新引擎实例、删除通知事件后重放同批，无重复 |
| T37 History过期重新扫描 | PASS | existing scan-guard/history-expired E2E，历史静默 |
| T38 Gmail侧标签/删除 | PASS | 标签、已读、归档及删除的模拟回归，不产生虚假新信 |

更大的真实邮箱、Windows 实机安装、真实 Gmail OAuth/Sent/Push、生产数据升级及新版 Docker 全容器故障注入：NOT RUN（需要本轮 CI 成功并在隔离真实 Google 账号验收）。不宣称生产就绪。

### 剩余边界

恢复汇总点击现有 /app/mail 收件箱（未发现可靠的指定邮箱 URL 规范）；通过 sourceAccountId 保留每邮箱通知偏好、权限隔离及局部缓存刷新。无可靠 History 来源的历史邮件保持静默。已在 Gmail 端读过或移入其他目录的迟到邮件由最新标签过滤，避免干扰。单次发送未知状态不提供重新发送入口。真实 Google 授权和 Gmail 发送证据必须在测试账号中验收，不接触业务邮箱。
