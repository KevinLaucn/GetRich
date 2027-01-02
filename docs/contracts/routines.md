# 例行任务与待办

在「任务工作区 → 例行任务」先选择手动、定时、Webhook、新邮件或聊天消息，再选择下一步。字段提取、HTML 转文字、JS 脚本、AI 智能体、条件、延时、发送邮件、回复聊天消息、HTTP 请求和创建待办都是可选步骤。仅当实际路径经过「创建待办」时才会生成待办。试运行使用样本执行脚本，展示返回值、分支、请求预览和待办标题。不入队、不发送、不请求外部接口，也不验证 CRM 公司是否存在。保存草稿不影响发布版本。发布会启用新版本。暂停后仍可手动运行已发布版本，包含聊天回复的规则除外。

规则和运行记录由账号与工作区隔离。待办详情可以回看运行，历史可以打开生成的待办。暂停、重试或修改规则都不会改变已有待办的处理状态。采用迁移 [0183](../../app/backend/migrations/0183_routines.sql)、[0184](../../app/backend/migrations/0184_routine_inbound.sql) 和 [0185](../../app/backend/migrations/0185_routine_actions.sql)，后端与客户端需要使用匹配的契约。

## 账号 API

以下路径均相对于 `/api/account/routines`，使用既有 Tasks 会话与来源校验，管理请求体上限 256 KiB。具体字段以 [OpenAPI](../../app/contracts/openapi.json) 为准。

| 方法与路径 | 用途 |
| --- | --- |
| GET 根路径 | 当前规则、最近 50 次运行、最新自动待办 ID |
| POST 根路径 | 保存或发布。修改需带原始 id 和 revision，冲突返回 409 |
| POST /preview | 用 definition 和 JSON 字符串 sample 模拟运行，不落库 |
| POST /{id}/toggle | 开启或暂停新事件。已入队步骤继续使用原版本 |
| POST /{id}/run | 手动运行，网络重试复用 requestId。含对外动作时须携带确认过的 publishedRevision，版本变化返回 409。成功表示已受理 |
| POST /{id}/rotate-key | 签发一次可见的密钥，旧密钥立即失效 |
| GET /history | 可用 ruleId、taskId 过滤，before 为上一页最早记录时间，按创建时间倒序 |
| POST /{runId}/retry | 从失败节点继续，复用运行 ID，成功节点不会重放 |

## 规则

- 单一入口，最多 64 个步骤。节点 ID 使用 UUID。条件满足走 next，否则走 otherwise。未连接的分支结束本次运行。发布校验拒绝重复 ID、环、未连接步骤和合流。
- 字段使用点路径。标题、描述、客户名称和 CRM 公司编号支持 `{{name}}`、`{{order.id}}` 等变量。变量内容不会二次解析。公司编号可为当前账号公司的 UUID 或外部编号，找不到时步骤失败。仅填名称不会创建 CRM 关联。
- 定时支持每天或 ISO 星期与 IANA 时区。夏令时缺失时刻跳过，重复时刻取第一次。停机恢复时合并错过的触发，按已记录的到期时刻运行一次，再推算未来时刻。定时输入的 date 使用规则时区。手动运行、试运行和 Webhook 未提供 date 时采用接收请求时的 UTC 日期，已提供的 date 保持原值。
- 规则发布后，运行始终引用创建时的版本。创建待办使用 `routine:{runId}:{nodeId}` 幂等键，来源为 routine。外部调用普通待办创建接口不能声明该来源或占用保留前缀。

## 动作与上一步输出

在字段旁点「插入字段」选择当前分支的上游输出。也可直接输入 `{{result.summary}}` 或 `{{httpResult.body.items.0.id}}`。变量只展开一次，缺少必填值时该步失败。例行任务的草稿、发布版本和待处理输入会保存在数据库中，请勿填入访问密钥、密码或含凭据的地址。

| 节点 | 配置 | 成功输出示例 |
| --- | --- | --- |
| AI 智能体 `ai_agent` | `instruction` 填固定指令，`body` 插入输入字段，`output` 填输出名，`jsonOutput` 默认关闭 | `aiResult.text` 为完整文本。JSON 模式另有解析后的 `aiResult.data` |
| 发送邮件 `send_mail` | 固定有发信权限的 Gmail 账号 `mailAccountId`，单个收件人 `to`、主题 `subject` 和纯文本正文 `body` 可引用变量 | `mailResult.status` 为 `queued`，`mailResult.jobId` 是发件队列作业 ID |
| 回复聊天消息 `reply_chat` | 仅聊天触发。正文可引用变量，目标固定为入站事件的原连接和原会话，需要有效授权和渠道回复权限 | `chatResult.status` 为 `submitted`，渠道提供时可取 `chatResult.messageId` |
| HTTP 请求 `http` | GET、POST、PUT、PATCH、DELETE。固定公网 HTTPS 域名及标准端口。路径与查询值可引用变量，GET 不带正文，其他方法可填 JSON | `httpResult.status` 为 2xx 状态码，`httpResult.body` 为解析的 JSON、UTF-8 文本或空响应的 null |

例如，聊天触发后由脚本返回 `{ summary: input.text, customer: input.name }`，输出字段设为 `result`。HTTP 节点可以向固定接口提交 `{"customer":"{{result.customer}}","detail":"{{result}}"}`。占满整个 JSON 字符串的引用保留原值类型，混合文本中的变量按字符串转义。后续回复可以写「已登记，编号 {{httpResult.body.id}}」。试运行时可在输入样本添加 `"httpResult":{"status":200,"body":{"id":"DEMO-1"}}` 模拟响应，默认响应体为空对象。

邮件和聊天动作沿用管理员、工作区和渠道权限。邮件入队后由已有发件服务处理，入队或提交均不表示送达。HTTP 请求不跟随跳转、不使用代理，域名解析后校验并固定公网地址，超时 8 秒，JSON 请求体与响应各限 32 KiB。仅 2xx 且响应可解析时继续执行。

已确认未提交的失败步骤允许人工重试。提交结果不明或动作成功但结果未能保存时，历史记录的 `retryBlocked` 为真。请先核对目标服务记录，重新发起一次运行可能重复发送。

## AI 智能体

- 分析邮件时，输入可写「主题：{{subject}}，摘要：{{text}}」，指令填「用一句话概括询价内容，保留数量和交期」。下一步可用 `{{aiResult.text}}` 创建跟进待办。邮件与聊天的 `text` 仍是最多 240 字的摘要。
- 需要自动回复时，选择聊天触发，输入 `{{text}}` 或脚本输出 `{{result.text}}`。打开 JSON 输出，指令填「判断是否需要人工处理，返回 review 布尔值和 reply 回复文本，不承诺价格或交期」。条件节点检查 `aiResult.data.review` 等于 `false` 后，才用「回复聊天消息」发送 `{{aiResult.data.reply}}`。其他情况可以创建待办。邮件正文也可直接引用回复，收件人请单独指定。
- 试运行预览请求，使用模拟回复，不调用模型。可在输入样本中提供 `"aiResult":{"text":"示例","data":{"review":false,"reply":"请告知数量。"}}` 来检查分支和发送内容。实际执行只向账号默认 AI 服务提供指令和指定输入，不附带助手历史或其他运行字段。模型只生成内容，只有另选发送节点才会发给客户。
- 指令最多 4000 字节，变量只能放在输入内容中。展开后的输入最多 32000 字符且不超过 32 KiB，输出最多 32 KiB。默认模型不可用、超过 45 秒、输出为空、未正常完成或 JSON 模式未得到有效对象时，停止后续步骤。人工重试可能再次消耗模型额度。

## 接收 Webhook

发布 Webhook 规则后，在卡片的钥匙按钮生成地址和密钥。请求为 `POST /webhooks/routines/{id}`，正文为最大 64 KiB 的 UTF-8 JSON 对象。遵循 [Standard Webhooks 签名格式](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)。

1. 发送方在服务端保存密钥。去掉 `whsec_` 前缀并按 Base64 解码得到签名用字节。
2. 设置 `webhook-id` 为每条事件唯一的 ID，重投保持不变。`webhook-timestamp` 是当前 Unix 秒数。允许的时钟差为五分钟。
3. 对事件 ID、英文句点、时间戳、英文句点、原始请求体按顺序组成的字节串计算 HMAC-SHA256。将 `v1,` 和结果的标准 Base64 编码拼接到 `webhook-signature`。签名后不能重新序列化正文。
4. 验签、落库和首步入队提交后返回 202 及 runId。同一规则重复接收同一事件只返回原 runId。暂停或轮换密钥后旧请求被拒绝。

示例正文为 `{"name":"林女士","html":"<p>请发一份报价</p>"}`。将 html 转为 text，条件设为 text 包含「报价」，真分支创建「跟进 {{name}} 的询价」。工作台展示的样本不会保存为正式触发器输入。事件输入只保存在业务运行上下文中，不进入通用队列，成功后清空。失败时保留上下文供重试，避免发送凭据和无关的个人信息。

## 消息触发

- 新邮件使用 `mail`。匹配 Gmail History 新增且首次归档的收件箱邮件，沿用 30 分钟新鲜度限制。已读和未读均可触发。历史同步、修复补录、自发邮件、草稿、投递回执、垃圾邮件和废纸篓不会触发。输入包含 `name`、`senderEmail`、`subject`、`text`、`date` 和 `sourceAccountId`。
- 新聊天使用 `chat`。可按 `channel` 选择网站、Facebook、Instagram、WhatsApp 或微信。接收渠道的入站消息和微信已绑定用户的新消息，排除历史同步和送达状态。输入包含 `name`、`text`、`channel`、`conversationId`、`date` 和 `sourceAccountId`。
- Instagram 确认撤回后，删除匹配的待处理事件，清空未完成运行的输入并停止后续步骤。这类运行无法重试。已提交的外部操作和已创建的待办不会撤销。
- 两种事件都可选择来源账号。留空时匹配当前所有符合条件的来源。日期取事件的 UTC 日期，摘要最多 240 字，不传完整邮件、附件或凭据。消息匹配独立于桌面通知开关。仅对接收时已启用且事件时间不早于本次启用的规则入队。缺少聊天时间时以接收时间为准。
- 每条匹配规则独立运行。同一规则按来源和事件键去重。触发时固定发布版本，执行前复核授权。创建待办时从可信来源关联邮件或会话，手动样本、Webhook 正文和脚本均不能指定这个关联。

## JS 脚本

选择 `script`，在 `code` 填写同步函数体，`output` 填写单个字段名，例如 `result`。脚本接收当前输入的副本。后续步骤只能读到写入指定字段的返回值。以下示例可接条件「result.quote 等于 true」，满足时创建「跟进 {{result.sender}} 的询价」，另一条分支留空。

```js
return {
  quote: /报价|询价/.test(input.text || ""),
  sender: input.name || input.senderEmail || "客户"
}
```

发布时只检查语法。每次执行使用独立 QuickJS 子进程，不提供文件、网络、宿主接口、模块加载或异步任务。每条规则最多 8 个脚本，单段源码最多 8 KiB，步骤上下文最多 256 KiB，返回值必须可表示为 JSON 且不超过 32 KiB。虚拟机堆限 16 MiB，栈限 256 KiB。启动等待上限 8 秒，子进程就绪后才传入源码和数据。脚本时间预算 250 毫秒，父进程等待执行结果的上限为 1.3 秒。脚本失败停在当前步骤，可从历史重试。重试使用原版本。脚本不能直接创建待办或发送外部消息。
