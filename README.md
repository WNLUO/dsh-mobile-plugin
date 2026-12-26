<!-- 移动端插件功能、连接设置与开发说明。2026-12-14：三端各留一个下载徽章，安卓改指官网下载页。2026-12-11：移除 iOS TestFlight 测试版下载徽章。2026-12-09：合作平台首位加 ModelGo 横幅与介绍。2026-12-07：安卓下载统一为全语言包。2026-12-07：合作平台加模真真横幅与介绍。2026-12-04：合作方对外名称补上「 AI」。 -->
<h3 align="center">AI-HUB 移动端插件</h3>

![AI-HUB：手机和平板上的 DeepSeek Harness 会话界面](https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/main/assets/banner.jpg)

<p align="center">
  <a href="https://ai-hub.wnluo.com/android/"><img alt="安卓 下载" src="https://img.shields.io/badge/%E5%AE%89%E5%8D%93-%E4%B8%8B%E8%BD%BD-3DDC84?style=for-the-badge&logo=android&logoColor=white"></a>
  <a href="https://ai-hub.wnluo.com/ios"><img alt="App Store" src="https://img.shields.io/badge/App_Store-%E4%B8%8B%E8%BD%BD-black?style=for-the-badge&logo=appstore&logoColor=white"></a>
  <a href="https://appgallery.huawei.com/apptest/4ZQHYpe13dG"><img alt="鸿蒙内测 下载" src="https://img.shields.io/badge/%E9%B8%BF%E8%92%99%E5%86%85%E6%B5%8B-%E4%B8%8B%E8%BD%BD-C7000B?style=for-the-badge&logo=huawei&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-mobile-plugin"><img alt="npm" src="https://img.shields.io/npm/v/dsh-mobile-plugin?style=flat-square"></a>
  <img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square">
  <img alt="platform" src="https://img.shields.io/badge/platform-iOS%20%7C%20Android-999999?style=flat-square">
  <a href="README.ru.md"><img alt="Русский" src="https://img.shields.io/badge/README-%D0%A0%D1%83%D1%81%D1%81%D0%BA%D0%B8%D0%B9-2f81f7?style=flat-square"></a>
  <a href="EN-README.md"><img alt="English" src="https://img.shields.io/badge/README-English-2f81f7?style=flat-square"></a>
</p>

<p align="center">远程你的 DeepSeek Harness</p>

**这是DeepSeek Harness 的插件。** 装上之后，可以通过网络链接你的 DeepSeek Harness —— 看会话、接着聊、管理文件和工作区，进度实时同步。提高你的生产力，让你摆脱生产环境的束缚。

它和绝大多数 DeepSeek Harness 插件不一样的一点：**这个APP不是网页套壳，它更适合生产工作，它不为噱头稀奇而设计，一切以提高生产力为原则**。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/main/assets/connection-dark.svg">
    <img src="https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/main/assets/connection-light.svg" alt="手机 App 经中转或局域网连到你电脑上的 DeepSeek Harness" width="720">
  </picture>
</p>

连的是**你自己的 DeepSeek Harness**，不是某个云端服务。



## 功能

### 会话与工作区

- 新建、接着聊、改名、搜索会话，也能从任意一条分出分支单独往下走。
- 工作区建、改名、删除、置顶、归档都在手机上完成，排序会同步回电脑。
- 回复逐块流式到达，跑到一半就能看见；工具调用也是实时的。
- 手机上读过，电脑那边的未读绿点跟着消失；侧边栏的展开状态两边同步。

### 不用回电脑也能操作

- **审批与提问**：电脑上会弹的卡手机上同样有，权限请求、选择题、多选、自定义回答都能直接点。
- **排队插话**：正在跑的时候补一句，按队列排在当前这一步之后。
- **Git**：看状态和 diff、暂存、提交、推送、切分支，提交信息可以先让模型写。
- **文件**：浏览目录、读文件，也能把手机上的文件传回电脑，落在固定的收件目录。
- **插件**：手机上的插件市场里搜索、安装、更新、卸载；插件自己也能升级。
- **模型**：随时换模型，看有哪些渠道和可用模型，本机自建的渠道也能在手机上配。
- **日程与子代理**：定时任务能看、新建、改、暂停恢复、立刻跑一次、删掉；看正在跑的子代理，打断它或补一句话。

### 连接

- 连法有好几条，手机自己挨个试、挑能通的那条：经 relay v2 隧道从公网连回来、同一个 Wi-Fi 下走局域网直连，也能用自建穿透的直连地址、IPv6 直连、TCP 直连和点对点直连。
- 局域网默认端口是 **51887**，已有配置沿用保存的端口。占用时先重试原端口，仍被占就自动换到可用端口并保存——不看你配了什么、也不看手机是什么版本；只有自己勾了「固定端口」才保留原端口并提示释放占用。公网入口另走插件专属回环入口，不再依赖局域网默认端口；被占时自动绕开，绕不开时面板弹窗给指引。
- 插件自带的 Cloudflare、frp、ZeroNews 会跟随端口变更自动更新落点（ZeroNews 需官方客户端 4.1.1+，用 `tunnel <id> set-local` 原地改，不重建、不删云端隧道）；外部穿透软件和手填的固定地址由你自己的配置指向，插件改不到，换端口后要到那边同步。
- 不想让插件替你改 ZeroNews 云端隧道或自动换客户端的话，在本机 `$DSH_HOME/relay.json`（未设置 `DSH_HOME` 时默认 `~/.dsh/relay.json`）里加 `"zeroNewsAutoMaintain": false` 再重启：已有隧道沿用它自己的落点，失配时只报错让你自己改，不跑 `set-local`、不预下载新版客户端。缺省为开。
- 手机与电脑之间不再经过地址目录服务：配对后的心跳、配对二维码与各线路自己的地址直连，APP 换网后靠在线心跳与各线路状态恢复。
- 配对码与配对策略可选，设备凭据能单独吊销，也能一次全撤。
- 离线推送随地址目录服务一并停用；电脑在线时任务完成与交互卡提醒仍正常送到手机。
- 自建中转要配 `TUNNEL_REGISTER_SECRET`（电脑侧填同一个值），否则谁都能把隧道注册成你的实例、顶掉你的连接；中转会在注册回执里告诉电脑有没有校验，`/api/relay/status` 的 `tunnelGuard` 显示 `enforced` / `open` / `unknown`（老中转不发就是 `unknown`）。
- 公用中转保底开关 `"publicRelayFallback"` 缺省为开（装配会按清单源拉签名清单），但当前签名清单为空、官方公用中转已退役休眠，没有可用的公用线路，别把它当出门在外的保底；不想拉清单也不想连公用中转服务器的话，在 `$DSH_HOME/relay.json` 里加 `"publicRelayFallback": false` 再重启。

移动 API 只开手机需要的口子（`/api/mobile/v1/*`）—— 不暴露 shell、系统设置与任意文件写入。

## 远程电脑

不想带着主电脑走的时候，可以从另一台电脑上用完整的 DSH 网页操作它。在家里的 A 电脑生成一份一次性绑定，到随身的 B 电脑上一点，就能通过本机地址打开 A 的完整网页，不用域名，也不用手机参与。

<p align="center">
  <img src="https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/main/assets/remote-computer.jpg" alt="在另一台电脑上通过本机地址打开 DeepSeek Harness 的完整网页" width="720">
</p>

窗口优先由插件随包分发的桌面显示壳打开，Mac 上按官方桌面端的样式排版；每次访问一小时，可自动续期。用桌面壳打开时快捷键和桌面端一致，按你本机保存，只作用于这台远程窗口，用普通浏览器打开还是网页版那套。细节和撤销方式见 [docs/remote-computer.md](docs/remote-computer.md)。

## 安全与隐私

移动端协议 v2 的会话，用的都是从设备主密钥（`deviceKey`）派生的会话密钥做逐请求加密：请求和回包都是密文，签名也只对密文计算。中转在这条路径上只转发密文，看不到会话内容。

App 里预置了由项目运营的默认中转地址，开箱就能连；也支持换成自己搭的中转。为了让手机端的高频读（会话列表、工作区等）不用每次都打到电脑上的主进程，会话列表和工作区镜像快照会经中转推送、在这一层缓存做读取隔离。这些列表快照会经过中转：已配对的手机都声明支持时，清单用这台电脑的实例历史密钥加密后再推，中转只存密文；只要有一台还不支持，就仍按原样明文推送，老设备的行为不变。v2 加密会话的内容不走这条捷径，仍以密文传输。

配对一律按**完整档**授权，没有「只读 / 审批」两档可选——档位选择在产品上不提供（多一档既挡不住有心人，又要多一套界面）。这意味着任何一台配对成功的设备都能：

- 改中转地址、端口、配对策略这些网络与开关配置；
- 安装插件（含任意 npm 包），也就是能在这台电脑上落地可执行代码；
- 读写已登记的工作区路径、改模型与渠道配置。

所以要收回权限只有一条路：在设备列表里**解绑**这台设备（或一次全撤）。别把配对码发给不信任的人，也别在公共场合展示二维码。

## 安装与更新

装好手机 App 只是第一步，插件装在这边才算接通。

在 DeepSeek Harness 的 **设置 → 插件** 里搜索并安装 `dsh-mobile-plugin` 进行安装，然后打开 **设置 → 移动端 → 打开配置页面** 做配对。配对二维码、当前监听地址和中转状态都在那一页，手机上的所有功能都从这页开始。插件会自动更新，通常更新后不用重启 DeepSeek Harness。

想在没有屏幕的服务器上跑，见 [无头部署与配置接口](docs/headless-deploy.md)，本机接口、移动 API 和会话清理的说明都在那里。

### 自动更新与更新校验

插件默认会自动更新；不想让它自己更新，可以在插件面板里关掉。默认开着，是想让插件始终跟得上 DSH 的版本——DSH 大版本升级时，插件落后容易被落下、直接失效，跟着更新能少踩这个坑。

桌面完整包的 OTA 更新，安装前会先做一次 Ed25519 签名校验：发布方用私钥对版本、平台、通道、包的 sha256 和下载地址签名，客户端用内置公钥验签，验不过就不装。签名私钥离线保管，不跟发布服务器放在一起，中转也拿不到它。

## 为什么做这个

DeepSeek Harness 跑在电脑上，但我不是一直坐在电脑前。出门、在别的房间、躺床上，想知道刚才那个任务跑到哪一步了，或者它正卡在一个要我点的审批上，只能走回去。

这个插件的出发点就这么窄：不是把整个 DeepSeek Harness 塞进手机屏幕，而是让人离开电脑之后，还能看见、还能接着聊、还能把该点的那一下点掉。

所以有两条线是硬的。一条是网络：不要求公网 IP、不要在路由器上开端口、不要为了用一次去配 DDNS，插件从内网主动往外出，手机顺着回来。另一条是能力：手机上只开需要的那几个口子，能看会话、能审批、能传文件、能改点配置，但不把 shell 和任意文件写入递到手机上 —— 手机丢了或者被人捡到，损失是可估的。

## 和别的方案比

**用手机浏览器开 DeepSeek Harness 的网页**：不用装东西，但每次都得记住地址，界面按桌面尺寸排，在手机上要靠缩放拖拽；没有推送，离开页面就什么都不知道；审批那种要点准的东西最难用。

**远程桌面**：本质还是操作那块屏幕，手机只是个显示器。网络断了就是黑屏，小屏上做任何事都要先放大。

**各家 AI 助手的手机 App**：那些跑在厂商的服务器上，会话、文件和额度都在别人那儿。这里连的是你自己电脑上那个 DeepSeek Harness，模型是你配的，文件在你硬盘上。



## 交流与反馈

不方便的话发邮件到 <admin@wnluo.com> 或 <wnluo2@gmail.com>。用着顺手就给仓库点个 star，这是最实在的支持。

隐私政策见 [PRIVACY.md](PRIVACY.md)，常见问题见 [SUPPORT.md](SUPPORT.md)。

## 赞助与合作

公司或产品想支持这个项目的长期维护，见 [赞助与合作页](https://ai-hub.wnluo.com/sponsor)（也可直接发邮件到 <admin@wnluo.com> 说明合作意向）。赞助用于持续的维护与发版；它换来的是鸣谢与沟通渠道，不会解锁功能、不带来特权，也不表示与深度求索存在隶属或背书关系。个人想支持的话，仓库点个 star、App 设置页里的「赞助」入口，或者在[爱发电](https://ifdian.net/a/AI-HUB)支持（微信 / 支付宝都可以）。

### 合作平台

<table>
  <tr>
    <td width="380" align="center">
      <a href="https://modelgo.ai/?utm_source=dsh-mobile-plugin&utm_medium=sponsorship&utm_content=readme&campaign_id=dsh-mobile-plugin&ad_group_id=readme" target="_blank" rel="noopener noreferrer"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/main/assets/modelgo-dark.svg"><img src="https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/main/assets/modelgo.svg" width="260" alt="ModelGo"></picture></a>
    </td>
    <td>
      <strong>ModelGo × DSH Mobile｜企业级 AI 模型 API，一个 Key 接主流模型</strong>
      💡&nbsp;一个 Key：Claude、GPT、Gemini、DeepSeek 等最新主流模型统一接入，随时切换。
      🎁&nbsp;新用户福利：注册即享 6 折 DeepSeek V4.1 Flash，首充赠最高 $25。
      🔗&nbsp;走 <a href="https://modelgo.ai/?utm_source=dsh-mobile-plugin&utm_medium=sponsorship&utm_content=readme&campaign_id=dsh-mobile-plugin&ad_group_id=readme" target="_blank" rel="noopener noreferrer">专属链接</a> 注册，即支持本项目持续维护。
    </td>
  </tr>
  <tr>
    <td width="380" align="center">
      <a href="https://www.infistar.cc/register?aff=KXHFFGTF&ref_source=link" target="_blank" rel="noopener noreferrer"><img src="https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/main/assets/infistar.png" width="163" alt="InfiStar 无限星河 AI"></a>
    </td>
    <td>
      <strong>无限星河 AI × DSH Mobile｜内置渠道 · 全模态统一 API</strong>
      💡&nbsp;原生内置：InfiStar 无限星河 AI 已作为一条预设渠道放进 App 的「选服务商」，填上自己的 Key 就能用，不用手动配端点。
      🎨&nbsp;多模态：文本、图像、视频等主流模型一个入口，兼容 OpenAI、Anthropic Messages 与 Gemini 三种接口格式。
      ⚡&nbsp;按量结算：一个 Key 接多家模型，调用记录与用量可查。
      🎁&nbsp;通过 <a href="https://www.infistar.cc/register?aff=KXHFFGTF&ref_source=link" target="_blank" rel="noopener noreferrer">专属链接</a> 注册，即支持本项目持续维护。
    </td>
  </tr>
  <tr>
    <td width="380" align="center">
      <a href="https://mozhenzhen.com/go/dsh-mobile-plugin" target="_blank" rel="noopener noreferrer"><img src="https://raw.githubusercontent.com/WNLUO/dsh-mobile-plugin/main/assets/mozhenzhen.jpg" width="360" alt="模真真：买 AI 前先查真假比价格"></a>
    </td>
    <td>
      <strong>模真真 × DSH Mobile｜买 AI 前先查真假比价格</strong>
      💡&nbsp;比价：2000+ 模型、35 万+ 渠道同台对比，官方订阅、按量 API 与套餐换算一屏看清。
      🔍&nbsp;验真：5000+ 中转站、10 万份报告，查模型真假与真实口碑，避开套壳和降智。
      🎁&nbsp;买号 / 充值与羊毛：号商与商品看清价格和售后，每天更新免费额度与公益站合集。
      🆓&nbsp;全部免费，模真真自己不卖 AI 服务，排名只看数据；走 <a href="https://mozhenzhen.com/go/dsh-mobile-plugin" target="_blank" rel="noopener noreferrer">专属链接</a> 了解详情。
    </td>
  </tr>
</table>

这是推广合作关系，不构成项目对 ModelGo、InfiStar 无限星河 AI、模真真的背书；功能对所有人一致，不会因合作解锁或隐藏能力。

## 仓库地图

这一节写给「用 AI 读这个仓库」的人，也写给要改插件的开发者：先在这里定位，再读具体文件，别从仓库根一路翻。把这一节和对应文件一起交给 AI，比让它自己从根目录开始找快得多。

### 目录分工

- `host.js`、`lib/index.js` —— 插件入口与 Cordis 装配。
- `lib/impl.js` —— 运行时总装：状态、本机服务、各条线路模块都在这儿挂上去。
- `lib/routes/` —— HTTP 接口。`mobile-api.js` 是手机用的 `/api/mobile/v1/*` 路由表与心跳；`control-plane.js` 是电脑面板用的本机接口。改端点时两端契约要一起看。
- `lib/mobile/` —— 手机要的数据怎么裁：流式事件、会话投影、审批、推送、配对。
- `lib/relay/` —— 中转注册、线路清单、配置与状态落盘。
- `lib/remote/` —— 远程电脑：绑定、选路、窗口。
- `lib/zeronews/`、`lib/jdxb/`、`lib/frpc/`、`lib/cloudflared/`、`lib/p2p/`、`lib/tailcat/` —— 已经接好的线路，加新线路照它们的形状写。
- `lib/panel/` —— 桌面面板的构建产物；源码在 `React/`，只改源码，产物与源码一起提交。
- `config/` —— 预设、随包技能、扩展清单。
- `test/` —— `node --test` 的测试，一个文件对一个领域，文件名可以直接当搜索关键词。
- `docs/` —— 契约与接入文档，见下。

### 文档

- [移动端接口契约](docs/mobile-api-contract.md)：自己实现一个客户端时读这份，配对、加密信封、端点清单。
- [把一条线路接进插件](docs/line-integration.md)：加新线路要改哪几处。
- [手机扩展作者须知](docs/extension-authoring.md)：写手机里的扩展页，包怎么放、怎么和 App 通信。
- [无头部署](docs/headless-deploy.md)：没有屏幕的服务器上怎么跑、本机接口怎么用。
- [聊天嵌入页顶部栏](docs/chat-embed.md)：网页插件怎样在手机聊天页保留顶部栏。
- [远程电脑](docs/remote-computer.md)：从另一台电脑打开这台电脑的完整网页。
- [更新连续性](docs/update-continuity.md)：自更新时各平台、各线路的行为与验证清单。

### 排查从哪下手

- 手机连不上、选路不对：先看 `lib/relay/` 的线路清单和候选顺序，再对照手机上的线路状态；数据在电脑上，别从云端猜。
- 某个接口 404 或参数对不上：对照 `lib/routes/mobile-api.js` 与 App 侧的路径常量，两边同时改。
- 手机上少了内容、或者流量异常：看 `lib/mobile/` 的裁剪口径，事件里哪些字段不下发都在那儿。
- 面板上看不到某条线路或某个开关：本机路由和 `React/` 面板都要改，只加状态面板不会出现。

## 开发

```sh
pnpm install --frozen-lockfile
npm test
```

要接一条新线路，先读[把一条线路接进插件](docs/line-integration.md)。

改过 `React/` 面板源码，先在该目录跑 `pnpm run build`，并把生成的 `lib/panel/index.html` 和源码一起提交。

网页插件需要在手机聊天页保留网页顶部栏时，见[聊天嵌入页顶部栏接入](docs/chat-embed.md)。

## License

MIT，见 [LICENSE](LICENSE)。

> 2026-12-22 修复：统计 worker 读取多帧 zstd 会话日志时逐帧解压（此前 Node 只解首帧 header，事件全丢、按天用量恒空、用量落 history 桶）；修复后账本自动回填。
