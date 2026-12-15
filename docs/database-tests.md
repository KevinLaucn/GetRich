# 后端验证

后续在这里添加业务服务和接口集成测试。当前没有后端测试运行器。

Run the Rust archive reconciliation regression with
`bash app/backend/tests/run-mail-reconciliation.sh` from the project root. This
uses a new PostgreSQL 16 container with the pinned image already available
locally, a random loopback port, a least-privilege worker login and a loopback
Nylas mock. It needs neither current deployment configuration nor a mailbox.
