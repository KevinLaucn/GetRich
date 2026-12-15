# Nylas 本机 Docker 部署

Mac mini 本机测试由不纳入 Git 的 `dev/docker-compose.yml` 管理，应用仅发布在 `127.0.0.1:4178`。使用 Rust 镜像，不通过源码预览或 Vite 读取真实邮件。不要用生产模板覆盖现用编排。

- 新配置在「设置 → 集成 → 服务连接 → Nylas」保存。凭据由 Rust 应用加密存入 PostgreSQL；不写入浏览器或镜像。
- 邮箱授权在「设置 → 邮件」单独完成。回调使用访问应用的 Origin 加固定路径 `/api/integrations/nylas/callback`，如 `http://localhost:4178/api/integrations/nylas/callback`。已保存 API Key 不等于已授权邮箱。
- 主密钥是独立的 32 随机字节，用无填充 base64url 表示。不能覆盖加密现有记录用的主密钥。
- 旧环境变量仅供 [Rust 一次性导入](production-https.md)，不覆盖数据库中已保存的集成。更早的本机 JSON 授权文件不再提供导入命令，可自行重新授权。

真实授权与隔离验证见 [Nylas 本机接入](nylas-local.md)；对公网部署见 [生产 HTTPS](production-https.md)。
