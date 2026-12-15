# 提案：macOS 锁屏时的一键解锁与隐私屏

## 问题

DSH 的 computer-use 在 macOS 上用 `CGSessionCopyCurrentDictionary()` 判断会话是否被锁：
`CGSSessionScreenIsLocked` 为真即 `sessionLocked: true`，工具会报 `SESSION_LOCKED`，并明确要求
「stop UI actions and ask the user to unlock the desktop session」。

所以用户离开座位、屏幕一锁，AI 就完全做不了 GUI 操作；人回来解锁后，屏幕上做着什么又全程可见。
反馈里提过两个愿望，按能落地的顺序：

1. **一键解锁**：用户已经允许这台机器给 AI 用，只是不想每次手动输密码；
2. **隐私屏**：解锁后让屏幕对旁边的人不可见，但不中断 AI 的 computer-use（远控操作是同一方向）。

这份 PR 先做第 1 件（本地、可选、默认不生效的一个 DSH 工具），第 2 件只列方案，不写进代码。

## 边界：不要把它做成手机 API

这个仓库的 README 写得很清楚：移动 API 只开手机需要的口子，不暴露 shell、系统设置与任意文件写入。
解锁屏幕比这些都敏感，因此本提案：

- **只挂在本机 DSH 的 `tools` 服务上**（`dsh_screen_guard`），不在 `/api/mobile/v1/*` 下加任何路由，
  也不新增 `lib/mobile/permissions.js` 权限位，手机端拿不到它；
- **默认不生效**：用户在本机自己把登录密码存进 macOS 登录钥匙串的
  `ai.dsh.screen-guard` 这一项，工具才从「not_configured」变成可用；没存只会如实报未配置；
- **工具永远不接收密码参数**，也不把密码写进返回值。模型无法「问用户要密码再填」，密码不经过对话；
- 不是绕过登录认证：它就是替用户做「在锁屏框里输入登录密码并回车」这一件事。需要该 Mac 的
  登录后用户锁屏；FileVault 开机解锁前、没有控制台会话的场景不支持。

## 用户怎么开

在「终端」里自己执行（终端会提示输入密码，输入时不回显；密码不会出现在命令历史里）：

```sh
security add-generic-password -U -a "$USER" -s ai.dsh.screen-guard -w
```

查看是否已配置：`security find-generic-password -s ai.dsh.screen-guard >/dev/null && echo ok`。
不想用了：`security delete-generic-password -s ai.dsh.screen-guard`。

钥匙串条目存在，即表示用户授权；宿主需要给调用 `osascript` 的进程「辅助功能」权限
（系统设置 → 隐私与安全性 → 辅助功能；首次用 System Events 发按键时 macOS 会弹窗）。

## 本 PR 的实现

- `lib/mobile/screen-guard.js`：新增 `dsh_screen_guard` 工具和纯逻辑；
- `lib/impl.js`：在 `tools` 子作用域里挂上它（和 `dsh_feedback` 同一个 `ctx.inject(['tools'], …)` 模式）；
- `test/screen-guard.test.cjs`：不碰真锁屏、不读真钥匙串的单测。

工具只有三个动作：

| action | 做什么 |
| --- | --- |
| `status` | 读 `CGSSessionCopyCurrentDictionary()`，回报 locked / unlocked / unknown，以及钥匙串是否已配置（不读出密码） |
| `unlock` | 已锁时：`caffeinate -u -t 1` 唤醒显示器 → 从登录钥匙串取密码 → `osascript` 把密码经 **stdin** 交给 System Events `keystroke`，再 `key code 36` 回车 → 重新读状态，只有 `locked === false` 才说成功 |
| `lock` | 做完后收尾锁定屏幕（Control-Command-Q）。不是自动回锁，模型做完应主动调 |

几个有意的细节：

- 密码**不放在 osascript 的参数/environment 里**（`ps` 能看到参数），而是写进子进程 stdin 的 AppleScript；
- 任何失败信息都会把密码替换成 `[redacted]`；工具输出不包含密码；`status` 只报 configured 布尔值；
- 状态判定抄 `NativePlatform.swift`：`CGSSessionScreenIsLocked` 真 → 已锁；否则仅当
  `kCGSSessionOnConsoleKey && kCGSessionLoginDoneKey` 都真 → 未锁；其余一律 unknown，不猜；
- 只返回一次成功的读。computer-use 端仍需重新取一份 `getCapabilities()`，不要复用旧状态；
- 工具说明写明只在 `sessionLocked` / `SESSION_LOCKED` 后、用户已配置时使用，用完调用 `lock`。

## 怎么验证

本地跑：

```sh
node --test test/screen-guard.test.cjs
```

单测用假 runner 覆盖：状态解析（含 JXA 输出走 stderr）、AppleScript 转义、没配置不发送、
从钥匙串取到的密码不出现在结果里且只进 stdin、osascript 报错脱敏、重读为 unlocked 才算成功。

**还没在真机上验证过整个解锁流程。** `System Events` 的 `keystroke` 要辅助功能权限，不同
macOS 版本的锁屏输入行为也可能有差异；如果维护者愿意收，希望在真 Mac 上先手动验收一次再当稳定功能。

## 第 2 步：隐私屏，先留方案不写代码

做到「解锁了屏幕也不被人看到」，可选：

- **VoiceOver 的 Screen Curtain（屏幕帘）**：macOS 自带的把屏幕变黑、系统仍可用的功能，
  默认可按 Option-Command-F11 开关，也能用 System Events 发 `key code 103 using {command down, option down}`。
  代价：要先开 VoiceOver（会有语音，得关掉 VoiceOver 的提示），是否适合静默自动化要真机测；
- **自建全屏黑色覆盖窗**：AppKit 小窗口铺满每块屏、置顶、忽略事件，不让鼠标穿透。
  最干净，但要多一个原生 helper，工作量最大；
- **`pmset displaysleepnow` 之类只熄显示器**：不叫隐藏屏幕；而且「显示器熄灭后要求密码」的设置
  很可能马上重新锁上，不能作为主方案。

建议先收下第 1 步，等维护者认可这条路，再另开 PR 做第 2 步（优先 VoiceOver 屏幕帘验证）。

## 想请教维护者

1. 这种本机、opt-in、只在 tools 服务上的 `dsh_screen_guard` 放在本仓是否合适，还是更适合独立 dsh-plugin？
2. 用登录钥匙串（`security find-generic-password -s ai.dsh.screen-guard -w`）存登录密码这条路径能否接受？
3. 若方向对，下一步要不要我把隐私屏也做进来？
