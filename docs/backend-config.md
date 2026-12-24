# 后端配置

生产环境从私有 `config/app.env` 注入应用启动配置，后端在启动时集中读取与校验；业务代码不解析 Compose 文件。HTTP 站点、管理员、主密钥、像素域名及旧集成设置导入见[生产部署说明](production-https.md)。业务集成配置（包括 Gmail OAuth 与 Pub/Sub 邮件开关）保存在数据库，由管理员在应用内管理。旧 Zernio Key 与支持的 Frankfurter 环境配置可一次性导入。托管 Docker 由数据库及后台管理实际 Gmail 配置，不要求通过旧环境变量强制开启邮件；兼容的 `GETRICH_MAIL_PROVIDER` / `FACAI_MAIL_PROVIDER` 只接受 `none` 或 `gmail`。Redis 模式和 URL 由 Compose 注入。生产模板使用 `GETRICH_*`；明确支持的 `FACAI_*` 旧键仅为兼容，不新增旧键。

权限边界：数据库所有者口令用于 PostgreSQL 和一次性初始化，不传给长期运行的应用。应用、邮件 webhook、同步和像素分别用各自的最小权限角色。部署口令与主密钥由运行环境注入，第三方业务凭据由数据库加密保存；普通管理接口不返回明文；仅[明确允许回显的集成字段](contracts/integrations.md)可由管理员按需查看，部署主密钥、数据库口令和 OAuth 令牌不回显，不进入前端包、仓库、镜像和日志。
