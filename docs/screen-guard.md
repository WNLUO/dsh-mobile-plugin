# 提案：macOS 锁屏时的一键解锁与隐私屏

## 问题

DSH 的 computer-use 在 macOS 上用 `CGSessionCopyCurrentDictionary()` 判断会话是否被锁：
`CGSSessionScreenIsLocked` 为真即 `sessionLocked: true`，工具会报 `SESSION_LOCKED`，并明确要求
「stop UI actions and ask the user to unlock the desktop session」。

所以用户离开座位、屏幕一锁，AI 就完全做不了 GUI 操作；人回来解锁后，屏幕上做着什么又全程可见。
反馈里提过两个愿望，这个 PR 两件都做：

1. **一键解锁**：用户已经允许这台机器给 AI 用，只是不想每次手动输密码；
2. **隐私屏**：解锁后让屏幕对旁边的人不可见，但不中断 AI 的 computer-use。

## 边界：不要把它做成手机 API

这个仓库的 README 写得很清楚：移动 API 只开手机需要的口子，不暴露 shell、系统设置与任意文件写入。
解锁屏幕比这些都敏感，因此本提案：

- **只挂在本机 DSH 的 `tools` 服务上**（`dsh_screen_guard`），不在 `/api/mobile/v1/*` 下加任何路由，
  也不新增 `lib/mobile/permissions.js` 权限位，手机端拿不到它；
- **默认不生效**：用户调用 `dsh_screen_guard` 的 `enroll` 动作，本机弹隐藏输入框，让用户亲自输入一次
  屏幕密码；插件经 stdin 把它存进 macOS 钥匙串的 `ai.dsh.screen-guard` **专用条目**（不是读系统里已有的
  登录密码）。之后 `unlock` 自动读取这个条目并模拟输入，**用户不用再输**；没存只会如实报未配置；
- **工具永远不接收密码参数**，也不把密码写进返回值。模型无法「问用户要密码再填」，密码不经过对话；
- 不是绕过登录认证：它就是替用户做「在锁屏框里输入登录密码并回车」这一件事。需要该 Mac 的
  登录后用户锁屏；FileVault 开机解锁前、没有控制台会话的场景不支持。

## 用户怎么开

第一次只做一次：让用户调用 `dsh_screen_guard` 的 `enroll` 动作。用户本人会在自己的 Mac 上看到一个
隐藏输入框（输入不回显），输一次屏幕密码并点「保存到钥匙串」后，插件经 `security` 的 stdin 把它存进
macOS 钥匙串的 `ai.dsh.screen-guard` 专用条目。之后每次 `unlock` 自动读取并键入，不再需要用户输入。

等价的手工终端命令（终端会提示输入密码，输入时不回显；密码不会出现在命令历史里）：

```sh
security add-generic-password -U -a "$USER" -s ai.dsh.screen-guard -w
```

查看是否已配置：`security find-generic-password -s ai.dsh.screen-guard >/dev/null && echo ok`。
不想用了：`security delete-generic-password -s ai.dsh.screen-guard`。

这个专用钥匙串条目存在，即表示用户授权；宿主需要给调用 `osascript` 的进程「辅助功能」权限
（系统设置 → 隐私与安全性 → 辅助功能；首次用 System Events 发按键时 macOS 会弹窗）。

## 本 PR 的实现

- `lib/mobile/screen-guard.js`：新增 `dsh_screen_guard` 工具和纯逻辑（含隐私屏的 AppKit JXA helper）；
- `lib/impl.js`：在 `tools` 子作用域里挂上它（和 `dsh_feedback` 同一个 `ctx.inject(['tools'], …)` 模式）；
- `test/screen-guard.test.cjs`：不碰真锁屏、不读真钥匙串的单测。

工具共有七个动作：

| action | 做什么 |
| --- | --- |
| `status` | 读 `CGSSessionCopyCurrentDictionary()`，回报 locked / unlocked / unknown，以及专用钥匙串条目是否已配置（不读出密码） |
| `enroll` | 用户本人面前弹隐藏输入框，亲自输入一次屏幕密码（不回显）；经 stdin 存进 macOS 钥匙串的 `ai.dsh.screen-guard` 专用条目。之后 `unlock` 自动用，不必再手输。没有 password 参数 |
| `unlock` | 已锁时：`caffeinate -u -t 1` 唤醒显示器 → 从 `ai.dsh.screen-guard` 专用钥匙串条目自动取密码 → `osascript` 把密码经 **stdin** 交给 System Events `keystroke`，再 `key code 36` 回车 → 重新读状态，只有 `locked === false` 才说成功。成功后默认挂一笔「任务结束回锁」（见下） |
| `lock` | 主动立即回锁（Control-Command-Q）。任何时刻都能调；成功会清掉待执行的任务结束回锁 |
| `privacy_on` | 在每个显示器上盖一层无边框黑色置顶窗（AppKit helper），让旁边的人看不到屏幕；不影响锁屏状态与可访问性树 |
| `privacy_off` | 杀掉 helper，所有黑色遮罩立即消失 |
| `privacy_status` | 报隐私屏遮罩当前是 on 还是 off（只记本进程起的 helper） |

### 一键解锁的有意细节

- 密码**不放在 osascript 的参数/environment 里**（`ps` 能看到参数），而是写进子进程 stdin 的 AppleScript；
- 任何失败信息都会把密码替换成 `[redacted]`；工具输出不包含密码；`status` 只报 configured 布尔值；
- 状态判定抄 `NativePlatform.swift`：`CGSSessionScreenIsLocked` 真 → 已锁；否则仅当
  `kCGSSessionOnConsoleKey && kCGSessionLoginDoneKey` 都真 → 未锁；其余一律 unknown，不猜；
- 只返回一次成功的读。computer-use 端仍需重新取一份 `getCapabilities()`，不要复用旧状态；
- 工具说明写明只在 `sessionLocked` / `SESSION_LOCKED` 后、用户已配置时使用，用完调用 `lock`。

### 任务结束回锁（不是计时器）

- `unlock` 成功后默认给**这个 Agent**挂一笔待回锁：`relockPending: true`，按 `exec.agent.id` 记归属。
  不设倒计时、不设时限——任务做多久都不会提前锁屏。
- 宿主 `agent/status` 事件把这个 Agent 的一轮变成 `idle`（答完、退出或被中止）时，
  `installTaskEndRelock` 的 `ctx.on('agent/status', …, { global: true })` 监听会触发：
  先 `privacy_off` 关掉隐私屏遮罩，再发锁屏快捷键回锁。只看同一个 `agent.id` 的 `idle`，别的 Agent 不会误触发。
- 不想等任务结束，可以随时调用 `lock` 主动回锁；`unlock` 传 `relock_on_task_end: false` 就不挂这一笔。
  回锁成功后清 pending；锁屏失败会把 pending 还回去，留给下一次事件重试。
- `status` 会带 `relockPending` 报告有没有待执行的任务结束回锁。

### 隐私屏怎么实现（第 2 步）

- 不需要编译原生 helper：`privacy_on` 起一个常驻 `osascript -l JavaScript`（JXA，`ObjC.import('AppKit')`）
  子进程；它给 `$.NSScreen.screens` 的每块屏建一个 `NSWindow`：
  `NSWindowStyleMaskBorderless`、`NSColor.blackColor`、`alpha 1`、`level 1000`、
  `hasShadow false`、`ignoresMouseEvents false`（遮罩会接住点击，不让人点到后面的窗口）、
  `hidesOnDeactivate false`、`setSharingType($.NSWindowSharingNone)`、
  `NSWindowCollectionBehaviorCanJoinAllSpaces | FullScreenAuxiliary | Stationary`，然后 `orderFrontRegardless`。
  App 是 `NSApplicationActivationPolicyAccessory`（无 Dock 图标），最后 `app.run` 常驻。
- helper 在 stderr 打 `DSH_PRIVACY_OVERLAY_READY <屏幕数>`，`startPrivacyOverlay` 等到这个标记
  （3 秒超时）才返回 `ok:true`；`privacy_off` 对 child `SIGTERM` 即关。child 意外退出则遮罩也消失。
- 局限：只盖当前已连接的显示器（之后新接的屏不会自动盖）；遮罩不阻止系统截屏 API，
  `NSWindowSharingNone` 能不能挡住 ScreenCaptureKit 要真机验——真要隐藏内容还要在真机看一遍；
  改为靠可访问性树操作，不要依赖截图。非 macOS 七个动作里跟隐私屏有关的三个报 `unsupported_platform`。
- 考虑过但没选的 VoiceOver Screen Curtain：需要先开 VoiceOver（会有语音），实际快捷键是
  VO-Shift-F11，即 Control-Option-Shift-F11（`key code 103 using {control down, option down, shift down}`）；
  不如 AppKit 遮罩可控。`pmset displaysleepnow` 只熄显示器且可能马上重新锁上，不作为方案。

## 怎么验证

本地跑：

```sh
node --test test/screen-guard.test.cjs
```

单测用假 runner 覆盖：状态解析（含 JXA 输出走 stderr）、AppleScript 转义、没配置不发送、
从专用钥匙串条目取到的密码不出现在结果里且只进 stdin、osascript 报错脱敏、重读为 unlocked 才算成功；
`enroll` 的隐藏输入框把用户输入经 stdin 写进专用条目且参数/返回值都不泄密；
另覆盖隐私屏的七个 action 路由、`privacyOn`/`privacyOff`/`privacyStatus` 状态机、READY 标记等待；
以及任务结束回锁：unlock 后按 Agent 挂 pending、非同一 Agent / 非 idle 不触发、
`agent/status`→idle 时先关隐私屏再锁屏、`relockOnTaskEnd:false` 不挂、没有计时字段。

在写这段的这台 macOS 上（无人工点击）做过一次只读/可逆冒烟：`getScreenState()` 返回
`{"locked":true,"onConsole":true,"loginDone":true}`；`privacyOn()` → `privacy_status` 为
`privacy_on` → 0.8 秒后 `privacyOff()` → `privacy_off`，都如预期。

**还没在真机上验证过整个解锁流程。** `System Events` 的 `keystroke` 要辅助功能权限，不同
macOS 版本的锁屏输入行为也可能有差异；如果维护者愿意收，希望在真 Mac 上先手动验收一次再当稳定功能。

## 想请教维护者

1. 这种本机、opt-in、只在 tools 服务上的 `dsh_screen_guard` 放在本仓是否合适，还是更适合独立 dsh-plugin？
2. 用 macOS 钥匙串的 `ai.dsh.screen-guard` 专用条目存用户在自己面前输入的屏幕密码（`enroll` 时隐藏输入框输一次，之后 `unlock` 自动读取并键入；不读系统已有的登录密码）这条路径能否接受？
3. 隐私屏用 AppKit 的黑色置顶覆盖窗（JXA 起常驻 `osascript`，不用编译 helper）来做，方向对不对？
