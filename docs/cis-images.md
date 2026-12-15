# 移动云 CIS 镜像同步

`.github/workflows/cis-image.yml` 在 `Build and publish image` 工作流成功结束后运行，并核实触发它的那一次运行中，`publish` 任务为同一个提交成功发布。PR 和未发布镜像的手动构建不执行同步；不检出或执行触发方代码。

上游 amd64 和 arm64 镜像分别使用 `ubuntu-24.04`、`ubuntu-24.04-arm` 原生 runner 构建，各自通过生产页面和管理员登录 smoke 检查后，由最终的 `publish` 任务合并镜像清单并更新正式标签。全套源码与空库迁移验收仍是构建的前置门槛；正式清单必须同时包含两个架构。原单机 QEMU 方式在 ARM64 Rust 编译阶段触达了 30 分钟超时，因此改用原生构建，保留构建超时及原有检查。原生 runner 标签见 [GitHub 官方说明](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)。

从 GHCR 的 `sha-<完整提交号>` 标签解析并固定镜像清单 digest，验证 Linux amd64、arm64 和两个架构的提交标签，再按 digest 复制，不重新构建。完整复制原清单（包括证明条目），验证 CIS 标签的清单原始字节 digest 与上游一致，并按 digest 检查两个架构的清单可读取。现阶段上游不传递独立的构建 digest；同一提交重跑并重写 GHCR 的 SHA 标签时，同步以本次解析到的 SHA 标签为准。

先同步 `cis-hub-jinan-1.cmecloud.cn/git/getrich:sha-<完整提交号>`，再从 CIS 上已经验证的 digest 复制出 `main` 或版本别名，同一仓库的镜像层可复用。若 GHCR 的对应别名已经指向另一个 digest，保留此次 SHA 镜像，但不回退 CIS 别名。

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 添加：

| 类型             | 名称           | 内容                                        |
| ---------------- | -------------- | ------------------------------------------- |
| Secret           | `CIS_PASSWORD` | 移动云 CIS 仓库登录密码                     |
| Variable（可选） | `CIS_USERNAME` | 默认使用 `YDY_1866470_fy8165`，换账号时覆盖 |

密码仅用于运行时登录，临时认证文件在任务结束时删除。读取私有 GHCR 使用内置 `GITHUB_TOKEN`，需要本仓库对该包有读取权限。只有 CIS 的 SHA 标签尚未通过验证时，才将 GHCR 镜像完整下载到 runner 临时目录的 OCI 布局，再上传 CIS；临时镜像在结束时删除。

GitHub 托管 runner 通过公网访问 CIS，必须在移动云开通仓库公网访问。不在 GitHub runner 配置 `10.163.118.59` 或 IPv6 内网 hosts；这类地址只适合同地域移动云主机。

如果上传遇到超时或 HTTP 500，工作流先重新读取目标标签，确认 CIS 是否已提交正确清单；尚未提交才重试，已经完成的标签不会重复上传。若当次工作流仍失败，可从 GitHub 手动重跑失败的 CIS 任务；临时目录不会带到下一次运行，但已经验证的 SHA 镜像和仓库已收到的镜像层可复用。旧运行重跑仍使用旧工作流；验证更新后的工作流需要一次新的上游发布。如果 CIS 持续拒绝多架构 OCI 或证明清单，工作流明确报错，不静默丢弃架构。缺少密码时先配置 Secret，再重跑。

服务器拉取示例：

```sh
docker login --username=YDY_1866470_fy8165 cis-hub-jinan-1.cmecloud.cn
docker pull cis-hub-jinan-1.cmecloud.cn/git/getrich:main
```

固定部署优先使用 `sha-<完整提交号>` 或工作流摘要记录的 digest。此工作流只同步镜像，不更新运行中的服务器和数据库。
