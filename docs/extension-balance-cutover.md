# 余额扩展：从 npm 插件切到新分发产物（切换清单）

> 配套 `docs/extension-distribution.md`。目标是把这个余额扩展从当前的「npm DSH 插件 + 宿主数据接口」
> 形态，迁到「独立扩展产物 + App 账号能力」。**App 侧改动暂缓**；本文把切换所需的步骤、App 需要补的
> 能力、以及现在就能先做的部分写清楚，等 App 那步拍板即可一步到位。

## 1. 现在这个插件承担了两件事

| 职责 | 现在由谁承担 |
| --- | --- |
| **分发** | npm 插件（`package.json` 的 `dshMobileExtensions`） |
| **数据** | 插件宿主路由 `/api/dsh-balance` + `package.json` 的 `dshMobileDataServices`，经 `typertGateway` 读宿主账号服务 |

新分发模型接管「分发」；「数据」在纯扩展形态下没有电脑侧提供方，需要 App 补一项账号能力。

## 2. 切换后的形态

- `ext-plugins/` 下这个扩展变成一个**纯扩展产物仓**：只有扩展源码目录（`manifest.json` +
  `index.html` + 资源）+ 发布配置；不再有 `package.json` 的 `dshMobileExtensions` /
  `dshMobileDataServices`、`index.js`、`cordis.patch.yml`、宿主路由代码。
- 产物由 `tools/extension-publish.mjs` 生成 zip + files.json + catalog，发到 GitHub `ext` release
  （主源），镜像节点自动同步作加速。**不进 APP 分发系统、不注册应用、不托管散文件。**
- `manifest.json` 删除 `hostData`（不再走宿主数据通道）；`window` / `entry` / 展示字段不变。

## 3. App 需要补的能力（App 侧，暂缓）

扩展页要把余额画出来，必须有 App 这一项兜住。两种实现方式，建议第一种：

**方式 A（建议）：新增同意档能力 `account.read`**
- 在 `app/src/services/extensions/capabilities.ts` 的能力表加一项 `{ id: 'account.read', tier: 'consent' }`
  （新增能力属接口变更，需同时抬 `EXTENSION_API_VERSION`）。
- App 侧处理：收到扩展请求时，用 App 已有通道取账号数据（App 现有移动接口 `/api/mobile/v1/deepseek-account`
  已经返回 `wallets` / `bonusWallets` / `links`，见 `dsh-mobile-plugin/lib/mobile/deepseek-account.js`），
  只回 `{ ok, status, balance:{ wallets, bonusWallets }, links }`，**不含凭据 / 账号 ID / token**。
- 在 `window.__dshExtension` 上暴露为 `account.balance(opts)`，与 file/storage 同一套「能力在才存在」的约定。
- 权限：consent 一次、可撤销，与现有同意档一致。

**方式 B（较轻）：复用 `host.action` 加一条 App 侧动作 `account.balance`**
- 在 `app/src/services/extensions/actions.ts` 的 `LOCAL_ACTIONS` 加一条，返回同样的数据；扩展走现有
  `{ kind:'action', action:'account.balance' }`。好处是不新增能力面，`host.action` 已是同意档。

> 二选一由 App 侧拍板；扩展页对两套都可适配（见第 4 节写法）。

## 4. 扩展页改动（已先做了一半，不破坏现状）

`extensions/balance/index.html` 的取数已改成**双通道**：

1. 优先 `window.__dshExtension.account.balance(...)`（新模型目标通道；App 未上线时它不存在）；
2. 回退 `window.__dshHostFetch('dsh-balance', …)`（当前插件的宿主数据通道）。

所以现在装上旧插件时照常能取数；将来 App 上了 `account` 能力，同一份页面直接走新通道，不用再改。
若最终 App 选了方式 B（走 action），只需把 `fetchData()` 里第一分支换成发一条 `action` 并等回执。

## 5. 切换顺序（可回滚）

1. ~~App 侧把账号能力做出来（方式 A）~~ —— 已实现：`account.read` 同意档能力在 App 里已落地。
2. 扩展页确认走新通道（第 4 节双通道已就位，优先 `account.balance`）。
3. 用 `tools/extension-publish.mjs` 产新产物；`--check` 通过后用 `tools/extension-release.mjs --apply`
   发到 GitHub `ext` release，镜像节点自动同步。
4. 确认手机从扩展市场（APP 那一档）装到新版并能读余额后，**再**移除 npm 插件骨架
   （`package.json` 的 `dshMobile*`、`index.js`、`cordis.patch.yml`、`lib/` 路由），
   `ext-plugins/` 成为纯产物仓。
5. 期间旧插件保留可用，作为回滚路径。

## 6. 现在就能做、不依赖 App 的

- 扩展页双通道（**已完成**）。
- 发布配置与命令：对扩展目录跑
  `node tools/extension-publish.mjs --ext <扩展目录> --out <产物目录> --channel stable --build <n> --base-url <前缀>`，
  再用 `--check` 自检。
- 产物的本地演练（打成 zip/files.json/catalog 并自检），证明「据此产出」这条链通。

## 7. 风险与注意

- 不要在没有 App 能力、又删掉宿主路由的中间态发布——那版页面取不到数据，是空壳。第 5 节的顺序就是为此。
- App 能力只回安全的余额与链接，不回账号凭据；隐私边界按同意档处理。
