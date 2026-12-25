WeChat 标志取自 [Simple Icons 16.0.0](https://github.com/simple-icons/simple-icons/blob/16.0.0/icons/wechat.svg)，随本地构建打包，不向第三方请求图片。商标归其所有者，仅用于标识渠道。

资源目录：[品牌文件](../app/frontend/src/assets/brands/)。本文中的文件名相对此目录。

## 集成 Logo

集成目录使用 `integrations/` 内的本地资源。新增集成时优先选服务商的官方图标；无品牌（如独立站访客统计）继续用 Lucide 功能图标。不在卡片中写 SVG 路径，也不运行时引用外链。

| 文件              | 来源                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `etsy.png`        | [Etsy 官方 YouTube 频道头像](https://www.youtube.com/@Etsy)，界面使用圆形头像外观                               |
| `amazon.png`      | [Amazon 新闻中心官方字标](https://press.aboutamazon.com/logos)，等比缩小                                        |
| `amazon-dark.svg` | [Amazon 新闻中心深底字标](https://assets.aboutamazon.com/59/21/d658597b447d97f8bc9aef3362e0/logo-inverse-1.svg) |
| `fedex.png`       | [FedEx 官网资源](https://www.fedex.com/waf/failover-objects/corp_logo.gif)，移除原 PNG 的透明留白               |
| `gmail.svg`       | Gmail 产品标识（集成目录本地资源） |
| `vaultwarden.svg` / `vaultwarden-dark.svg` | [Vaultwarden 1.38.0 官方图标](https://github.com/dani-garcia/vaultwarden/tree/1.38.0/resources)，原始 `vaultwarden-icon.svg` / `vaultwarden-icon-white.svg`，沿用原图与仓库 [AGPL-3.0 许可](https://github.com/dani-garcia/vaultwarden/blob/1.38.0/LICENSE.txt)（[原许可全文](notices/VAULTWARDEN-AGPL-3.0.txt)），仅用于品牌识别。 |
| `ups.svg`         | [UPS 官网资源](https://www.ups.com/assets/resources/webcontent/images/ups-logo.svg)                             |

商标归各自所有者，仅在本地工作台用于识别服务商，不表示合作或背书。

展示参考 ReUI `list-8`：按图形比例显示，不固定占用同一宽度，不统一加背景框、边框、阴影或裁圆。圆形只用于像 Etsy 这样选用频道头像的标志。厂商提供深浅背景版本时，分别使用对应原图，不用滤镜改品牌色。

## 邮箱服务商

- `mail/gmail.png`：[Google 官方 Gmail 产品图标](https://www.gstatic.com/images/branding/product/2x/gmail_2020q4_48dp.png)。
- 现行真实邮件连接器仅为 Gmail / Google Workspace。其他协议未接入。图标随构建打包，运行时不请求第三方图片。
