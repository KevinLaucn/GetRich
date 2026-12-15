# 外部集成接入约定

本文件定义职责和数据边界。Nylas 的本机模式见 [接入步骤](../nylas-local.md)；其他服务暂不提前规定 URL 或运行栈。

| 位置                                                           | 职责                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| `app/frontend/src/pages/settings/sections/ConnectionsSettings.jsx` | 设置入口、分类与页面路由                                     |
| `app/frontend/src/features/integrations/`                          | 集成卡片、品牌展示、配置弹窗和字段渲染；不请求厂商接口       |
| `app/frontend/src/config/integrations/index.js` | 静态服务目录、公开描述与分类；不表示已连接 |
| `app/frontend/src/config/integrations/frankfurter.js` | 已接入的 Frankfurter 公开配置选项 |
| `app/frontend/src/assets/brands/integrations/`                     | 独立存放 Logo，按服务 ID 命名                                |
| `app/frontend/src/services/integrations/connection-state.js` | 共享站内连接状态、在途请求去重与会话切换清理 |
| `app/backend/legacy-node/src/modules/integrations/`                            | 真正接入时建立；编排连接状态、测试、保存和权限               |
| `app/backend/legacy-node/src/integrations/<id>/`                               | 真正接入时建立；封装该服务的 API、授权、探测和错误转换       |

新增集成，先用稳定的小写短横线 ID，例如 `nylas`；前端注册和后端连接器使用同一名称。仅展示目录时不建空连接器、不收凭据、不创建无效开关；实际跨前后端才新增共享契约。服务是否允许多账号、要不要 OAuth 回调、可选哪些同步范围，由各服务能力决定，不强塞成同一套字段。

连接状态区分「当前配置通过测试」「配置已保存」「账号已授权」。只读测试不写入、不启动同步；保存启用的配置时重新验证即将保存的组合，不把草稿结果算到旧配置。启停来自配置，不能用健康徽章倒推。显式保存失败不得覆盖之前已生效的连接；授权、断开与同步单独处理。前端只接收可显示的非敏感状态，服务端管理凭据；不要把密钥、OAuth Token 或原始厂商错误响应交回浏览器。厂商地址由后端按服务限定，不信任表单传入的目标 URL。

Frankfurter 用的是[按来源发布的参考汇率](https://frankfurter.dev/)，不是交易实时价。已选择的非基准资产都需有有效报价才通过验证。当前没有定时同步，旧频率字段只保留兼容。Zernio 的检测不修改外部账号；生产环境须另行实现和验收正式认证，不放开本机预览限制。
