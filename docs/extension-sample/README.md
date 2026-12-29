<!-- 2026-12-30：能力口径与作者须知第 4 节对齐——装完就有，打开不再问。 -->
# 最小样例：抄这个目录起步

一个能装进手机、能跑、能跟 App 说话的最小扩展。它只有两个文件（外加这一页说明）——
这就是「一个扩展」的全部。

```
manifest.json   自述
index.html      入口页（固定这个名）
```

## 怎么拿它跑起来

1. 把整个目录拷到电脑上的开发目录，目录名就是它的标识（也就是它在手机上的 slug）：

   ```
   cp -r <这个插件包>/docs/extension-sample "$DSH_HOME"/extension-dev/example
   ```

2. 手机上：设置 → 扩展 → 打开「开发者模式」。**这一下之后就不用再管手机了** —— 电脑上这个
   目录里有什么，手机就自己在几秒内装上，你改了内容它也跟着变。扩展页末尾那段「本地开发」
   只是一张状态表（哪个包装上了、哪一版、正在装哪一份），没有「导入」这类按钮要你点。

3. 现在再改 `index.html` 里任何一个字，回到手机上重进这一页就是新的。要自动刷新，在你
   自己的插件仓库里串一条构建 + 拷到开发目录的循环，见 `docs/extension-authoring.md` 第 9.1 节。

## 它演示了这些事

- **读 App 给的内容**：`window.__DSH_EXTENSION__` 上的 `content` / `capabilities` / `versionName`。
- **让 App 办一件事**：发一条 `{ kind: 'action', action: 'chat.draft', params }`，等
  `dsh-extension-reply` 那个事件按 `id` 回。
- **挑文件 / 存文件 / 存自己那份数据**：三个入口都在 `window.__dshExtension` 上，而且
  **只在对应能力被授予时才存在** —— 所以先判存在再画按钮（这份样例就是这么写的）。
- **取数那条通道没连上后台时，页面该怎么说**：这份样例故意用了一个没登记的服务名，取数会拿到
  一条带 `code` 的失败响应，页面如实说「取不到数据」，而不是一直转圈。`window.__dshHostFetch`
  由 App 注入，跟清单里有没有 `hostData` 无关；新写法也不用声明 `hostData` —— 页面照常
  `fetch('/api/…')`（2026-12-10 起自动接管），让**你的插件**在 `package.json` 里声明
  `dshMobileDataServices` 就行（作者须知第 5.5 节）。

## 改的时候注意

- **不用在 `manifest.json` 里写 `capabilities`**（写了也不读）。能力是 App 侧写死的白名单，
  **装完就有，打开不再问**；页面侧按「先判存在再画按钮」写，整张表见作者须知第 4 节。
- 配色全用 `--dsh-theme-*` 变量，别写死颜色 —— 写死的话用户切到夜间，这一页还是亮白的。
- 顶栏与返回键由 App 画，页面里别再画一条。
- 要取电脑上的数据，得让**你的插件**（不是扩展目录）在 `package.json` 里声明
  `dshMobileDataServices`，见作者须知第 5.5 节。
- **怎么用 `localOrigins` 直接打开电脑上的本机网页**（这份最小样例故意不写，保持最小）：
  在自己的 `manifest.json` 里加一格，例如电脑上跑着 `magpie web`：

  ```json
  "localOrigins": {
    "web": "http://127.0.0.1:3430/"
  }
  ```

  打开扩展后 APP 会复用端口隧道补挂这一路，并注入
  `window.__DSH_EXTENSION__.localOrigins`（如 `{ web: "http://localhost:51234/" }`）与
  兼容旧写法的 `localOrigin`（第一项）。页面跳到 `localOrigins.web` 这个源后就是普通同源网页，
  cookie、WebSocket、相对 `/api/` 自然工作，APP 不再拦截 `/api/`。手机监听口可能与电脑上声明的
  端口不同，**必须用注入的 origin，别写死端口**；电脑上的目标服务要自己跑着，登录 key 由页面自己
  提示用户填。更多形状、数组写法和限制见作者须知第 15 节。
- 这份清单里的 `windowName` 只是摆个形状：它给独立窗口换标题，得和 `"window": true` 一起写才用得上
  （这份最小样例不默认开独立窗口）。再给一个 `"windowLogo": "logo.png"`（包里放同名图片）就能换
  任务卡图标。两格都不写就顶着 App 的默认名字 / 图标；各端落实不一样，见作者须知第 2.08.1 节。
