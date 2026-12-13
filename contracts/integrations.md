# 外部集成接入约定

本文件定义职责和数据边界。Nylas 的本机模式见 [接入步骤](../docs/nylas-local.md)；其他服务暂不提前规定 URL 或运行栈。

| 位置                                                           | 职责                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| `frontend/src/pages/settings/sections/ConnectionsSettings.jsx` | 设置入口、分类与页面路由                                     |
| `frontend/src/features/integrations/`                          | 集成卡片、品牌展示、配置弹窗和字段渲染；不请求厂商接口       |
| `frontend/src/config/integrations/providers/<id>.js`           | 每种服务的一份公开定义：目录、官网、授权方式、字段与验证文案 |
| `frontend/src/config/integrations/index.js`                    | 注册启用展示的服务；目录和表单都从同一描述读取               |
| `frontend/src/assets/brands/integrations/`                     | 独立存放 Logo，按服务 ID 命名                                |
| `frontend/src/services/integrations/`                          | 前端数据入口和表单本地校验；以后由这里调用我们自己的后端     |
| `backend/src/modules/integrations/`                            | 真正接入时建立；编排连接状态、测试、保存和权限               |
| `backend/src/integrations/<id>/`                               | 真正接入时建立；封装该服务的 API、授权、探测和错误转换       |

新增集成，先用稳定的小写短横线 ID，例如 `nylas`；前端注册和后端连接器使用同一名称。目录和表单可先上线，不创建空连接器和虚假状态。服务是否允许多账号、要不要 OAuth 回调、可选哪些同步范围，由各服务能力决定，不强塞成同一套字段。

连接状态区分「当前配置通过测试」「配置已保存」「账号已授权」。测试不写入、不启动同步；选项或凭据变更后，需要按新配置重新验证。显式保存失败不得覆盖之前已生效的连接；授权、断开与同步单独处理。前端只接收可显示的非敏感状态，服务端管理凭据；不要把密钥、OAuth Token 或原始厂商错误响应交回浏览器。厂商地址由后端按服务限定，不信任表单传入的目标 URL。
