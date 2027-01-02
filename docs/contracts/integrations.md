# 外部集成接入约定

Facebook、Instagram、WhatsApp 和 Threads 的管理员入口在渠道设置。配置、回调、授权边界与实测清单见 [Meta 官方集成](../integrations/meta.md)。Threads 仅绑定账号，不注册聊天连接。[WhatsApp Cloud API](../integrations/whatsapp.md) 的配置、模板及人工核对操作由 OpenAPI 定义。外部 GET/POST `/webhooks/meta/whatsapp` 分别处理验证挑战和签名事件，独立于站内 SDK。

WhatsApp 管理员手动刷新时调用 `POST /api/account/integrations/meta/whatsapp/verify`，只提交 `expectedRevision`，暂停或版本不匹配时拒绝访问 Graph。普通配置读取不触发外部请求。模板核对响应中的 `requestStatus` 仅表示精确请求的本地状态。仅当该请求仍未决，或未命中精确请求而有同内容未决记录时，才返回 `unresolvedRequestId`。

个人微信使用 [微信 Bot 接入与验收](../wechat-ilink.md)，支持多账号扫码、按连接启停和管理员指令。官方插件版本检查由服务器执行。

本文件定义职责和数据边界。Gmail 的接入与验收见 [运行说明](../gmail-mail.md)；其他服务暂不提前规定 URL 或运行栈。

Gmail 配置读取和保存响应使用 `requiredScopes` 表示邮箱必需权限，`optionalScopes` 表示授权时一并请求、允许拒绝的联系人头像权限。两组权限均取自授权请求使用的同一组常量，不表示已授权。旧服务器未返回可选列表时仅展示已知的必需权限。只有 Client ID 未更改时才可留空保留已存的 Client Secret。

| 位置                                                           | 职责                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| `app/frontend/src/pages/settings/sections/ConnectionsSettings.tsx` | 设置入口、分类与页面路由                                     |
| `app/frontend/src/features/integrations/`                          | 集成卡片、品牌展示、配置弹窗和字段渲染；不请求厂商接口       |
| `app/frontend/src/config/integrations/index.ts` | 静态服务目录、公开描述与分类；不表示已连接 |
| `app/frontend/src/config/integrations/frankfurter.ts` | 已接入的 Frankfurter 公开配置选项 |
| `app/frontend/src/assets/brands/integrations/`                     | 独立存放 Logo，按服务 ID 命名                                |
| `app/frontend/src/services/integrations/connection-state.ts` | 共享站内连接状态、在途请求去重与会话切换清理 |
| `app/backend/crates/getrich-server/src/`                            | 编排连接状态、测试、保存和权限               |
| `app/backend/crates/getrich-integrations/src/`                               | 封装该服务的 API、授权、探测和错误转换       |

新增集成，先用稳定的小写短横线 ID，例如 `gmail`；前端注册和后端连接器使用同一名称。仅展示目录时不建空连接器、不收凭据、不创建无效开关；实际跨前后端才新增共享契约。服务是否允许多账号、要不要 OAuth 回调、可选哪些同步范围，由各服务能力决定，不强塞成同一套字段。

连接状态区分「当前配置通过测试」「配置已保存」「账号已授权」。只读测试不修改业务数据、不更新已保存集成配置、不启动同步或发送邮件；Gmail 允许受控 OAuth Token 刷新及 CAS 持久化凭据；允许分阶段保存尚未完整的 Gmail 推送配置，但推送开关保持关闭；真正联通的测试结果必须对应当前已保存配置及授权身份，不把结构校验、Watch 注册或草稿结果当作真实投递。启停来自配置，不能用健康徽章倒推。显式保存失败不得覆盖之前已生效的连接；授权、断开与同步单独处理。普通接口只返回非敏感状态，OAuth Token 和原始厂商错误响应不交回浏览器。厂商地址由后端按服务限定，不信任表单传入的目标 URL。

已保存的 Google OAuth Client Secret 及 Zernio API Key 默认遮挡。管理员明确点击眼睛时，浏览器要求重新输入当前搞钱办登录密码，经同源 POST 提交单个字段、当前配置版本及本次密码验证；服务器共享登录的频率与并发限制，重新检查当前管理员会话，并仅在 HTTPS 或本机可信地址解密该字段，响应为 `no-store`。明文只在弹窗内临时展示，30 秒后、切走页面或更换配置时清除，不能当作编辑草稿，不写浏览器持久化存储。部署密钥、数据库密码、邮箱 OAuth 令牌及 Amazon Ads 自动签发的刷新令牌不属于可回显凭据；Amazon SP-API 手动提供的刷新令牌需同样显式验证后才可回显。服务端以 PostgreSQL 记录敏感凭据访问的操作者、服务商、字段、修订号、时间和结果，最多保留最近 10,000 条及 90 天（新访问时清理）。审计写入失败不释放明文。旧客户端未提交本次验证时拒绝释放。

Frankfurter 用的是[按来源发布的参考汇率](https://frankfurter.dev/)，不是交易实时价。已选择的非基准资产都需有有效报价才通过验证。当前没有定时同步，旧频率字段只保留兼容。Zernio 的检测不修改外部账号；生产复用正式管理员会话，并单独验收真实授权、Webhook 和发送能力。

## OAuth 公共基础层

- GetRich 身份认证仍由 `getrich-server/src/auth.rs` 管理；第三方授权不会创建 GetRich 登录身份。当前 OAuth 协议公共工具在 `getrich-integrations/src/oauth.rs`，复用现有 Reqwest 0.13 与成熟密码学依赖构造标准协议 URL、S256 PKCE、授权码及刷新表单、限制响应大小并安全分类异常。Gmail、Etsy、Amazon LWA 与适用的 Meta 流程复用；Facebook Page Token、Instagram BISU、Threads 长期令牌、厂商特殊错误或 API 仍由各自适配器负责。未引入第二个 HTTP/TLS 运行栈或独立认证服务。
- Amazon Ads、Etsy、Meta Facebook/Instagram/Threads 使用 `routes/integration_oauth.rs` 与 PostgreSQL 一次性授权意图：State 和发起会话保存摘要，PKCE/协议材料以用途及状态 AAD 加密，限制容量与 TTL。独立标签页 Cookie 按 intent 和回调路径隔离；跨站回调经同源完成页重新验证真实管理员会话，错误会话或错误厂商无法消费其他意图。配置修订及会话再次验证后才能保存凭据；当前单 App 实例用短时会话变更栅栏串行化最终本地 CAS 与注销、会话替换，不跨第三方网络请求持锁，多实例部署需另行使用数据库级协调。旧版本尚未完成的短期授权过程可重新发起，已有授权配置不变。
- Etsy 按 [Open API v3 当前授权范围表](https://developers.etsy.com/documentation/essentials/authentication/#scopes) 发起全部 12 项 OAuth scope（地址、邮箱、商品、资料、店铺、交易）。已有授权不会因保存应用配置或更新软件而扩大；必须显式重新授权。配置响应的 scopes 是下一次申请项，grantedScopes 是 Etsy 实际返回的授权项（旧记录无证据则省略）；令牌续期未返回 scope 时保留此前范围。完整 OAuth 范围不代表业务操作获准，写入仍必须由用户明确批准，店铺验证仅发起读取。回调 URL 由服务端现有公共 origin 配置生成。
- Gmail 继续使用现有持久化邮箱级授权意图和提交栅栏，PKCE verifier 按 state 摘要绑定加密；不改变 Google subject、Auth Generation、Token Version、Watch、History 或发送对账。一次性尚未完成的旧明文 PKCE 意图不再接受，用户可重新发起该次授权；已有账号不受影响。Gmail 集成健康状态来自实际邮箱授权状态，混合异常不显示全部健康。
- 商务验证按实际配置 revision 合并在途请求，旋转 Token 在单次持久化结果前不会因请求方断线丢弃；Etsy 已明确拒绝的未过期令牌最多一次受控刷新，临时错误不触发盲重试。物流保留独立 client-credentials 缓存；Gmail 邮箱级刷新、Meta 授权健康检查及 Threads 续期继续复用各自既有 CAS。外部错误不记录厂商原始描述或 Token。

## 数据权威、同步恢复与请求预算

- **数据权威**：原始外部状态由对应第三方平台确认；本地投影与缓存不自动成为外部权威。禁止无条件用旧外部响应覆盖较新的本地状态，禁止每次打开页面无条件全量拉取第三方数据。
- **同步与对账**：优先「本地优先读 + 增量游标同步 + Webhook 去重 + 租约定期对账」；遇到外部结果不明确时标记 `blocked` 交由对账流程恢复。
- **服务启停**：已配置的真实连接使用统一生命周期开关，停用不删除凭据或业务历史，阻止新增常规业务请求。未实现的目录条目不提供假开关；未配置先连接。配置页显式管理员「测试连接／授权验证」是独立操作，不代表后台启用。Google Translate、FedEx、UPS、云途、Zernio、Frankfurter、Amazon SP-API、Amazon Ads 与 Medusa 停用时普通保存不做隐式上游探测；更换 Zernio 凭据也不自动打开已停用的服务。
- **外部请求边界**：所有第三方 HTTP 请求必须复用持久 `reqwest::Client`、设定显式超时与禁止不受控重定向，遵守供应商限流与有界重试（禁止多层叠加重试），并在集成停用时立即停止常规业务与附属头像查询。
- **AI 供应商边界**：AI 能力统一经 `getrich-agent` 暴露给业务模块；OpenAI Codex（`openai-codex`）通过官方 `codex app-server --stdio` 与隔离 `CODEX_HOME` 运行（见 [Codex 集成说明](../integrations/codex.md) 与 [Agent 架构](../agent.md)），停用集成立即回收运行时子进程且不删除账号凭证。
- **窄用途翻译**：[邮件翻译](../integrations/mail-translation.md) 复用 Google Cloud Translation，并提供独立的 OpenAI Responses 翻译适配器。它不是通用 Agent：无工具、无对话状态，也不复用 Codex 账号。只有管理员明确启用邮件翻译并选择提供商后才可发送邮件纯文本。连接测试只发送合成文本。

### Vaultwarden（可选工具集成）

Vaultwarden 是兼容 Bitwarden 客户端协议的 Rust 服务端。它独立部署、保存保险库和管理用户登录，GetRich 不存储保险库数据密钥、API 明文或保险库内容，也不代理客户端认证；用户明确选择服务器加密保存模式时，经过真实客户端验证的主密码由 GetRich 使用现有 AEAD 密钥存储、当前管理员会话及本次搞钱办登录密码验证一次性授权释放。此模式不是对 GetRich 的零知识。

- 默认无配置、无保险库导航、无 Vaultwarden 运行时请求/轮询/后台任务。独立服务不会随 GetRich 默认 Compose 自动启动或拉取。可选 vault profile 使用独立镜像、网络及外部数据卷。
- 管理员可在「设置 → 集成服务 → 工具 → Vaultwarden」填写独立服务公网 HTTPS 根地址或固定的 `/vault` 前缀（标准 443 端口）；服务测试通过 DNS pinning、禁止重定向及内网目标限制，仅访问固定的 `/api/alive`、`/api/config`、`/api/version`，验证实际协议和同一公开域名及路径前缀。服务验证不代表账号已登录。
- 服务卡片通过统一 `GET /api/account/integrations/lifecycle` 与 `PATCH /api/account/integrations/vaultwarden/enabled` 读取和修改权威启停状态；必须提交当前修订号。启用时实际验证保存的地址；停用无需上游在线，原地址、账号归属、加密主密码全部保留并重新绑定修订号，同时撤销 GetRich 自动解锁挑战及导航能力。打开的原生保险库在本机变更时立即关闭 Worker，其他客户端在下次业务操作或开放页面 15 秒状态复查时关闭；不影响独立官方客户端的登录或容器本身。
- 管理员启用时再次实际验证服务，成功后保存公开地址及版本和配置修订号。停用保留配置且不访问独立服务。自托管服务可在同一机器上独立启动，通过独立 HTTPS 域名或精确 `/vault/` 路由连接；不扫描 Docker socket，不自动控制容器生命周期。停用或解除集成不会删除独立数据。
- 会话接口需要客户端主动发送 `x-getrich-vaultwarden: 1` 才返回已启用且已验证的可选 `vaultwardenOrigin`。普通旧客户端不会收到该新字段；关闭或未配置时不返回。Web 与桌面均按会话能力控制导航，按需加载页面。
- 保险库从「工具 → 保险箱」打开，使用 GetRich 原生页面 `/app/tools/vault`，不跳转到容器的 Web Vault、不使用 iframe。正式 Web 与桌面构建使用固定版本官方开源 @bitwarden/sdk-internal 0.2.0-main.1277 Worker，启用时按需加载；发布需保留对应源码、许可证与声明，禁止通过私有 SDK 替换，浏览器直接访问配置后的 HTTPS Vaultwarden API；Token、数据密钥和保险库完整明文不经过 GetRich 后端，也不持久化在浏览器存储；已明确开启服务器加密保存时，主密码通过独立 Worker 同源请求存储及经显式登录密码验证后的保存凭据解锁；重新打开页面不会静默释放主密码。详见 [原生开发验收](../integrations/vaultwarden-client.md)。

- 「保险库解锁码」仅用于 GetRich 原生保险库。初次设置可与明确输入且已通过 Worker 实际 Vaultwarden 登录验证的主密码一起原子保存；不能只用已登录 GetRich 会话或既有配置的修订号设码。重置时 Worker 先用用户输入的 Vaultwarden 邮箱及主密码真实登录，再由服务器在 `POST /api/account/integrations/vaultwarden/pin` 独立比对同一已保存主密码、账号、服务地址、配置修订号及当前会话的短时一次性挑战；不信任客户端声明，不返回任何主密码。若上游主密码已更换，须先重新连接。服务器仅保存专用 HMAC 验证值，不保存或回显六位数字。普通解锁也使用当前会话绑定的 30 秒一次性挑战，独立设备各自解锁，最多 64 个待兑换挑战。五次连续 PIN 错误持久锁定，只有证明 Vaultwarden 主密码后才可恢复；恢复另有独立的五次/十五分钟数据库限流，不影响普通 PIN 解锁。Web 与桌面共享 API，其他集成的 GetRich 登录密码二次验证不变；历史客户端的原显式 GetRich 密码解锁 API 保留兼容，不作为新保险库 UI 入口。解锁码不能用于其他凭据回显，不写入客户端持久存储。

本机隔离测试仅在显式构建参数 `--build-arg GETRICH_LOCAL_VAULTWARDEN_TEST=1` 的独立开发镜像、Docker 4178 回环入口及运行时 `FACAI_VAULTWARDEN_DEV_ORIGIN=http://127.0.0.1:8222` 同时存在时允许这一精确的测试地址。服务应仅监听回环 8222 端口，使用固定的开发网络别名 `getrich-vaultwarden-dev`，且公开 DOMAIN 一致；除此之外任何 HTTP、内网地址均拒绝。HTTP 仅供探活（Vaultwarden 1.38.0 的 Web Vault 注册/登录要求受信任的 HTTPS）；不应使用该 HTTP 测试入口录入真实主密码。正式镜像不启用该编译特性。账户会话读取仅使用单应用启动时载入并在配置成功提交后立即更新的非敏感内存能力快照，不查询数据库、不访问保险库。

同域路径及原生 React 保险库共享 GetRich 浏览器安全上下文，并不提供独立安全边界。Worker 可限制密钥/Token 的可见性，但不能抵御同源 XSS：表单及已显示的明文仍处于页面内存和 DOM。GetRich 会话 cookie 限定在 /api 或 /api/account，通知 service worker 限定在 /app/ 且无 fetch/cache handler。正式启用必须完成独立安全和许可证审查，不能把密码管理原型当作已审计的生产客户端。详见 [可选部署说明](../production-https.md#可选-vaultwarden-独立服务)。

## 运费查询工具（可选工作区功能）

- FedEx、UPS、云途的配置界面不再提供环境选择；未配置时返回 production，界面的测试、保存固定使用正式环境。已有沙盒配置不自动迁移、不复用其凭据尝试正式认证；重新配置时须填写正式账号及密钥。历史沙盒配置的报价仍明确标记。
- 测试与保存仅在同环境、同账号范围沿用已存密钥。FedEx 比对账号编号，UPS 同时比对账号编号和 Client ID，云途比对 App ID。云途测试请求的 `sourceKey` 传空字符串表示清空，省略时可沿用同一应用的已存值。保存云途配置时，`sourceKey` 和 `originCode` 显式传 `null` 表示清空，省略才保留同一应用的值。

- 管理员在「设置 → 功能」独立维护运费查询启用意图、发货国家/地区和可选邮编、城市、州/省。默认无配置且关闭；不从发货业务、语言或浏览器位置推断默认国家。配置修订号通过 PostgreSQL CAS 更新；不保存厂商凭据的副本，不增加后台任务。
- 已登录工作区成员通过 `GET /api/account/tools/settings` 读取非敏感状态；仅同源管理员通过 `PATCH /api/account/tools/settings` 修改。启用必须存在至少一个已经配置并启用的 FedEx、UPS 或云途连接，且明确保存有效国家代码及至少一个连接需要的始发地址字段。连接健康状态不是实际报价成功的保证。
- `enabled` 表示保存的启用意图，`available` 表示当前至少一个符合配置条件的运输连接，`effectiveEnabled` 表示此刻至少有一个连接支持已保存始发地址且具备必要字段。最后一个匹配已保存始发地址的连接停用时工具立即丧失有效能力，后端直接查询亦拒绝；保存的启用意图和发货设置保留。服务连接中的独立测试入口不受工具开关影响。
- `POST /api/account/tools/shipping-rates` 只接受目的地、重量、可选完整三维尺寸及单位、发货日期和厂商筛选；发货地址由服务端从已保存配置读取，不允许请求覆盖。每个实际询价厂商并行执行，经已有运输连接器和 OAuth Token 缓存，独立展示成功或错误，不伪造金额、计费重、币种、配送日期。沙盒结果明确标记。不同厂商和路线的必要地址条件不相同；US、CA、GB、DE 实测一般报价仅需邮编，UPS 美国指定日期时效需收货城市，州/省按真实地址可选。没有邮编的地区需城市供 FedEx/UPS 定位，FedEx 发送空邮编字段而不伪造邮编；云途现有报价仅支持中国发货，实际始发渠道使用其集成配置的始发代码或云途账户默认渠道，发货城市、邮编和州/省不参与云途询价。
- 工具和原有集成询价共用当前单实例、单工作区最多两个活跃查询槽；超额请求立即返回 HTTP 429 和 `Retry-After: 2`，不排队或自动重试。每个已接纳查询使用读取并校验的凭据快照，已有请求可正常收尾；新请求重新核对开关及连接，不跨厂商网络调用持有配置写锁。

- FedEx、UPS 普通运费无需 `customsDeclaration`。按 OPS 询价规则，跨境指定日期时效在未提供实际申报时分别按 10 USD、100 CNY 参考货值估算（仅报价请求，不保存、不用于真实货件或清关，结果注明假设）；提供实际申报时使用真实资料。若默认估算被拒绝，则回退普通运价并注明时效不可用；UPS 美国收货城市缺失时直接查询普通运价。

### Amazon SP-API 私有应用授权

- 连接配置共用一组 LWA 凭据。卖家授权页签提供北美、欧洲 / 中东、日本和澳大利亚四个入口。仅创建预设授权时同时发送 `newAuthorization: true` 和可选的 `preset`（`na`、`eu`、`jp`、`au`）。预设不能重复占用，`jp` 和 `au` 都对应 `fe`。没有预设标记的旧记录和额外授权单独列出，保留原 ID。更新、测试及回显按授权 ID 定位，名称或区域相同也不会合并。旧客户端按原方式更新，无需提交标记，跨区域更换令牌时释放原预设。

- 一个 LWA 应用保存一份 Client ID / Client Secret；独立卖家授权分别保存名称、地区（NA / EU / FE）、Refresh Token、可选 Seller ID 元数据、默认站点与验证状态。既有单一配置在读取时转换为第一条授权，保留原令牌和真实参与站点；如果旧默认站点未参与而无其他有效站点，则标记待验证，不需要重新进行授权。
- 新授权必须明确提供自己的 Refresh Token；修改旧授权不能跨地区或跨应用偷偷复用令牌。保存时以供应商 Sellers API 的实际 marketplace participation 确认站点，默认站点仅从已参与站点选取。一个令牌可覆盖多个站点，地区并不等于卖家账号；例如日本与澳洲都使用 FE，但可能需要不同授权。Seller ID 是管理员提供的关联信息，不表示 Sellers API 已验证其身份。
- 旧客户端的单授权读取字段始终投影默认授权；新客户端可显式选择授权 ID、设定默认授权、进行只读连接验证。共享 Client Secret 轮换会重新验证全部已启用卖家授权，保留整体配置 CAS；Amazon Ads 独立 OAuth 流程不受影响。
- 刷新令牌回显仍使用当前管理员密码、配置版本、单次回显、30 秒隐藏、不落盘；选择指定授权 ID，不将所有令牌返回列表接口。
