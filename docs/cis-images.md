# 移动云 CIS 镜像同步

`.github/workflows/cis-image.yml` 在 `Build and publish image` 工作流成功结束后运行，并再次核实上游 `publish` 任务成功。PR 和未发布镜像的手动构建不执行同步。

从上游提交对应的 GHCR `sha-<完整提交号>` 标签解析 digest，按 digest 复制镜像，不重新构建。复制全部架构和清单并校验目标 digest，发布到 `cis-hub-jinan-1.cmecloud.cn/git/getrich`，保留 `sha-<完整提交号>` 和 `main` 或版本号标签；`main` 随成功发布更新，同版本标签重跑会覆盖。

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 添加：

| 类型             | 名称           | 内容                                        |
| ---------------- | -------------- | ------------------------------------------- |
| Secret           | `CIS_PASSWORD` | 移动云 CIS 仓库登录密码                     |
| Variable（可选） | `CIS_USERNAME` | 默认使用 `YDY_1866470_fy8165`，换账号时覆盖 |

密码仅用于运行时登录，临时认证文件在任务结束时删除。读取私有 GHCR 使用内置 `GITHUB_TOKEN`，需要本仓库对该包有读取权限。镜像先完整下载为 runner 临时目录中的 OCI 布局，再上传 CIS，避免慢速上传长期占用 GHCR 下载连接；临时镜像在结束时删除。

GitHub 托管 runner 通过公网访问 CIS，必须在移动云开通仓库公网访问。不在 GitHub runner 配置 `10.163.118.59` 或 IPv6 内网 hosts；这类地址只适合同地域移动云主机。

首次同步需验证 CIS 对多架构 OCI 清单和证明清单的兼容性；若仓库拒绝，工作流报错，不静默丢弃架构。缺少密码时先配置 Secret，再重跑失败的 CIS 工作流。

服务器拉取示例：

```sh
docker login --username=YDY_1866470_fy8165 cis-hub-jinan-1.cmecloud.cn
docker pull cis-hub-jinan-1.cmecloud.cn/git/getrich:main
```

固定部署优先使用 `sha-<完整提交号>` 或工作流摘要记录的 digest。此工作流只同步镜像，不更新运行中的服务器和数据库。
