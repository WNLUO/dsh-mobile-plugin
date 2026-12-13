# 手机扩展的分发机制（多源分发设计稿）

> 状态：设计稿（v0）。目标是与 App 自身的更新分发对齐，让扩展脱离 npm 插件、独立多源分发。
>
> **分发点口径（2026-12-11 用户定，定稿）**：APP 插件**不进 APP 分发系统** —— 那套要注册应用、
> 托管散文件，不该为扩展引入。分发只有两处：**GitHub `ext` release 作主源** +
> **镜像节点从 GitHub 自动同步作加速**（`lines.json` 里每个线路已有的 `artifacts.extension`
> 模板指向它们）。本文早先写的「四处副本 / 分发平台托管」已作废，下方相关段落按此口径修改。
> 安装主路径走**整包 zip + 本地解压**（与设备插件同构，用 `fflate`），不是逐文件下载。
>
> **取数口径（2026-12-14 用户定，覆盖 12-12 的「先到先用」）**：清单节点**并发请求，第一份
> 成功到达后留一段短宽限（约 0.6 秒）让更高 build 的赶上来，到点就返回当前最高的一份**。
> 取最高不等于"等齐所有线路"——不傻等慢路走满超时，市场页不会被卡住十几秒。镜像节点从
> GitHub 自动同步、进度天然不齐，先到先用会让停在旧版的镜像先返回、把旧版本推给全体用户，
> 故改为取最高构建号。不做跨来源条目合并、不做唯一性 / 内容冲突拒绝 —— 被推翻的那套复杂
> 防御没有回来。单条条目的收窄（slug、https 下载地址等）保留，那是「能不能装」的判据。
> 清单产物已发布到 GitHub `ext`（余额扩展 1.0.1 / build 3），镜像节点自动同步。
> APP 插件不进 APP 分发系统；过渡期接进来的 `/api/public/extensions` 已移除。默认清单源是
> GitHub `ext` + 已同步的 de / de-cdn / us-1 三台镜像。
>
> 关联文档：`docs/extension-market.md`、`dsh-mobile-extensions/docs/extension-authoring.md`（作者须知第 14 节）。

## 1. 背景

- 扩展**产物**早就是「一个目录 + `manifest.json`」，从来不是 npm 包（见作者须知 §1）。
- 被 npm 绑住的是**分发通道**：官方扩展随 `dsh-mobile-plugin` 的 npm 包下发（`extensions/`
  + `extensions/catalog.json`），第三方扩展随作者自己的 DSH 插件下发（`dshMobileExtensions`）。
- App 原先还有一条 `store` 通道（`app/src/services/extensions/catalog.ts`），从 APP 分发系统的
  `/api/public/extensions` 拉清单、逐文件下载——那条要注册应用、托管散文件，**不用于 APP 插件**。
- 结论：APP 插件改走「GitHub `ext` 主源 + 镜像加速」两处分发、清单按线路取最新、整包 zip
  本地解压并逐文件校验的模型，与 App 现有更新机制同构；扩展产物不再要求是一个 npm 插件。

## 2. 现状对照

| 维度 | App 自身更新 | APP 插件（目标） |
| --- | --- | --- |
| 源 | 平台 + GitHub(+加速前缀) + 自建镜像 | GitHub `ext` 主源 + 镜像加速（不走分发系统） |
| 线路清单 | `lines.json` 发 6 处并签名 | 复用 `lines.json` 的 `artifacts.extension` 模板 |
| 清单 | `app-release*.json` / `ota-release*.json` 静态自描述 | `extensions-catalog.json` 静态自描述 |
| 安装 | 整包 APK / OTA，分片 + sha + 签名 | 整包 zip + 本地解压 + 逐文件 sha |
| 更新 | 多节点并发取，取 `buildNumber` 最高的清单 | 按 `buildNumber` 比，手动点 |
| 镜像节点 | `mirror-node/` 同步 APK/OTA/lines | `sync_extensions()` 从 GitHub ext 同步，对外 `/e/` |

## 3. 目标架构

### 3.1 扩展产物（不再 npm）

- 一个自包含 zip：`<slug>-<versionName>.zip`，解压后就是扩展目录原样（根 `manifest.json` +
  `index.html` + 资源），**zip 内路径即落盘路径**，与现有 `install.ts` 兼容。
- 一份逐文件清单：`<slug>-<versionName>.files.json`，形状沿用现有 `parseExtensionFiles`：
  ```jsonc
  { "slug": "…", "versionName": "…", "assets": [{ "path": "index.html", "size": 1234, "sha256": "…" }] }
  ```
- zip 的 `size` 与 `sha256` 写进目录清单（整包兜底校验用）。

### 3.2 目录清单 `extensions-catalog.json`（按渠道一份）

静态、自描述、可复制、可签名；字段与现有 `ExtensionSummary`（`catalog.ts`）尽量兼容，
新增 `archive` 与 `channel`：

```jsonc
{
  "schema": 1,
  "channel": "stable",              // stable | beta
  "apiVersion": "1",                // 与 App EXTENSION_API_VERSION 对齐
  "generatedAt": "2026-12-11T04:00:00Z",
  "buildNumber": 128,               // 整份目录的发布序号，多源取最新用它
  "extensions": [
    {
      "slug": "dsh-balance",        // 稳定的扩展标识（安装目录名按它）
      "name": "DeepSeek 余额",
      "versionName": "1.0.0",
      "buildNumber": 3,             // 该扩展的发布序号，更新判断用它（> 已装）
      "apiVersion": "1",
      "description": "…",
      "author": "…",
      "capabilities": ["content.read"],
      // —— 下载：整包 zip 是主路径 ——
      "archive": { "url": "<base>/dsh-balance-1.0.0.zip", "size": 14191, "sha256": "…" },
      "files":   { "url": "<base>/dsh-balance-1.0.0.files.json", "count": 3, "size": 300 },
      // 逐文件字段保留给不需要本地解压的旧安装路径；APP 插件不要走它 ——
      // 那需要分发平台托管散文件（要注册应用），而 APP 插件不进分发系统。
      "manifestUrl": "<base>/dsh-balance-1.0.0.files.json",
      "assetBaseUrl": "<base>/",
      "fileCount": 3,
      // —— 展示与声明元数据（缺省可从 manifest.json 读）——
      "iconUrl": "<base>/dsh-balance-1.0.0/icon.png",
      "releaseNotes": "…",
      "purpose": "…", "sourceUrl": "…", "publicUrl": "…"
    }
  ],
  "signature": "base64(Ed25519 over canonical JSON)"   // 可选，见 3.5
}
```

清单里 `url` 可以是绝对地址；发布到不同分发点时由发布脚本按各自 base 前缀改写（或用同一份
相对路径 + 各点 base）。各节点清单独立：取数时并发请求，首份到达后留一段短宽限，
**在宽限内收集到的清单里取 buildNumber 最高的那份**、到点即返回，不等慢路（2026-12-14 口径）。
不做跨来源条目合并、也不因内容不一致拒绝条目；只比目录构建号。

### 3.3 两处副本（APP 插件不进分发系统）

1. **GitHub（主源）**：固定预发布 tag `ext`（与 OTA 的 `ota` tag 同理，不抢 `latest`），资产 =
   `extensions-catalog.json` + 各 `<slug>-<ver>.zip` + `.files.json`。发一次 GitHub release 就齐。
2. **镜像节点（加速）**：`mirror-node/mirror.py` 的 `sync_extensions()` 从 GitHub `ext` 自动拉取，
   按 sha 校验后对外 `/e/catalog.json`、`/e/<slug>-<ver>.zip`、`/e/<slug>-<ver>.files.json`。
   不需要单独上传、也不需要注册应用 —— 镜像只是 GitHub 产物的转发加速点。

**线路清单 `lines.json`**：每个线路已有的 `artifacts.extension` 模板指向上面两处（GitHub 直连 /
gh-proxy / 各镜像的 `/e/{asset}`），随 lines 签名发 6 处；App 取最新清单与整包时按线路选地址。

### 3.4 版本、渠道、更新

- **渠道**：`stable` / `beta`，跟随 App。起步只做 `stable`；字段先留好，避免以后加字段动清单 schema。
- **版本比较**：沿用 `app/src/services/updates/version.ts` 的 `parseBuildNumber` / `isNewer`；
  扩展更新按 `buildNumber` 比（用户自己点更新），`versionName` 继续作为展示用名字。
- **多节点并发竞速**：App 把各节点清单地址并发发出，**第一个成功返回且能解析的清单胜出**，
  直接用它自己的条目；失败 / 超时 / HTTP 错的那几路直接判负，不拖住胜出的一路，全失败就
  显示空态。不再做多源合并、同号优先级与内容冲突拒绝（用户 2026-12-12 明确推翻旧设计）。
  已实现于 `app/src/services/extensions/app-catalog.ts` / `app-catalog-source.ts`。默认清单源是
  GitHub `ext` 正式清单，镜像地址就绪后追加进默认表即可，取数代码不用改。

### 3.5 完整性

- 逐文件 `sha256` + 整包 `sha256`：安装时逐个校验，已能挡住传输损坏与半截包。
- **清单签名（可选，建议）**：沿用线路清单那套 Ed25519（`mirror-node/tools/sign-lines.mjs` 的
  keychain 与 `app/src/services/updates/lines.ts` 的验签路径），防止「目录被 https 劫持后指向恶意
  同源主机」。若不签，则至少靠 App 侧「可信 origin 白名单」（GitHub host / 镜像节点 host /
  lines.json 里的代理前缀）兜住「只能去已知主机取」。**这一点待评审确认后再定是否强制。**

## 4. 各分发点形态

| 点 | 形态 |
| --- | --- |
| GitHub release `ext`（主源） | `extensions-catalog.json` + `<slug>-<ver>.zip` + `.files.json`（纯静态，无 package.json） |
| 镜像节点（加速） | `/e/catalog.json`、`/e/<slug>-<ver>.zip`、`/e/<slug>-<ver>.files.json`（扁平文件名，从 GitHub 自动同步） |
| `lines.json` | `artifacts.extension` 模板（GitHub 直连 / gh-proxy / 各镜像 `/e/{asset}`） |

## 5. 发布流程

**作者 / 官方出产物**：扩展目录 →（打包脚本）→ `<slug>-<ver>.zip` + `.files.json` + 一条 catalog 条目。

**发布（官方）**：产物与 catalog 发到 GitHub `ext` release（`tools/extension-release.mjs --apply`）→
镜像节点自动 `sync_extensions()` 拉取、按 sha 校验 → `lines.json` 的 `artifacts.extension`
模板已指向两处，随 lines 签名发 6 处。**不碰分发系统、不注册应用、不托管散文件。**

**手机更新（App）**：并发取清单、短宽限内取最高 build 的整份 → 与已装 `buildNumber` 比 → 用户点安装/更新 →
按线路取整包 zip → 本地 `unzipSync` 解压 → 逐文件 sha 校验 → `stageAndCommit` 转正、留 previous。

## 6. 兼容与过渡

- **保留现有 `plugin` / `dev` 两条来路不破坏**（`remote.ts` / `market-rows.ts` 的 origin 机制不动）。
  新模型是给「正式分发」用的；官方扩展不再走 npm，第三方插件带扩展作为过渡能力可保留。
- **逐文件字段只是兜底**：catalog 条目仍有 `manifestUrl` / `assetBaseUrl` / `fileCount`，但 APP
  插件的安装主路径是整包 zip + 本地解压，不走逐文件（那条要分发系统托管散文件，已砍掉）。
- `dsh-mobile-plugin` 的 `extensions/catalog.json` 现在为空（官方随 npm 发的扩展事实为零），
  与 npm 解耦的影响面很小。

## 7. App 侧改动（状态）

已实现（市场页 `ExtensionMarketScreen` 分两块、APP / 设备两个列表页）：

1. `app/src/services/extensions/app-catalog.ts` / `app-catalog-source.ts`：单条收窄（两种线上
   清单形状）与多节点并发取（取 buildNumber 最高的清单，不做多源合并 / 唯一性 / 冲突拒绝）。
2. `app/src/components/AppExtensionListScreen.tsx`：APP 插件列表，安装走整包 zip + 本地解压。
3. `app/src/components/DeviceExtensionListScreen.tsx`：设备插件列表，装到一台或多台电脑 DSH。
4. 设置页加两个子页路由；11 种语言补齐文案。

待确认 / 后续：

- `lines.json` 的 `artifacts.extension` 取址（`selfHostedExtensionUrls()`）是否接进 APP 列表的
  下载路径；起步可先用 GitHub `archive.url` 固定地址，镜像加速作为增量。
- 清单签名是否强制（见 3.5）。

## 8. 未定 / 待确认

- 清单是否强制 Ed25519 签名（见 3.5）。
- 起步是否只做 `stable`（建议是，字段留好）。
- 扩展 `slug` 的唯一来源：目录名 / `manifest.json` 的 `id`（现以 manifest `id` 为准、目录名兜底）。

## 9. 落地顺序（进展）

1. ~~本文定稿~~ —— 口径已定（GitHub 主源 + 镜像加速，不进分发系统）。
2. ~~打包/发布工具~~ —— `tools/extension-publish.mjs` / `extension-release.mjs` 已完成并自检通过。
3. ~~镜像节点 `sync_extensions()` + `/e/` 路由 + `lines` 模板~~ —— 已实现（`mirror-node/`、
   `lines.json` 的 `artifacts.extension`）。
4. ~~App 侧并发竞速取数 / 安装 / 市场分页~~ —— 已实现（见第 7 节）。
5. ~~发 GitHub `ext` release~~ —— 已发（余额扩展 1.0.1 / build 3，镜像自动同步）。
   过渡期那条 `/api/public/extensions` 已从默认清单源移除。
6. 真机验证：市场页装余额扩展、`account.read` 读余额。
7. 清单发布后把镜像节点地址追加进默认竞速表（不改取数代码）。
