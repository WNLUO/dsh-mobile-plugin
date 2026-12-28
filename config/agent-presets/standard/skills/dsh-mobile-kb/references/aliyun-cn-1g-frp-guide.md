# 阿里云国内站 1G 小机 + frp：盯流程 AI 的执行教程

这份教程只写给在用户电脑上盯流程的 AI。网页负责用户操作，本机脚本负责确定性部署；你主动盯进度、发现卡住或失败就接手，处理完把流程还给脚本，最后按要求回一条反馈。

## 谁做什么

- 用户本人做：注册、实名、下单付款、在浏览器里用主账号登录授权。身份和钱的事不代办，主账号授权也必须本人点，别索要账号密码或验证码。
  - 登录页默认可能先给出 RAM 子账号登录方式；这套流程要用**主账号**登录，别用 RAM 账号。主账号登录入口就在输入框下方，需要用户自己手动点一下才会进入常规登录页；用户卡在登录页、说登不上或页面不对时，先提醒他点输入框下面的主账号登录入口，用主账号登，别当成网络或流程故障，也别索要账号密码。
- 网页做：入口、拉起本机浏览器授权、进度展示；凭证由阿里云 CLI 授权后自己管理、自动续期，不再建 RAM 子账号、不再抄 AccessKey。
- 范围与取舍：这里用的是用户自己的主账号授权，权限范围比原来的临时子账号大（主账号通常带全部云产品权限）。这是用户明确认可的取舍，换来免建子账号、免抄密钥、凭证自动续期；不要再引导用户回到建子账号、抄 AccessKey 的旧路。
- 本机脚本做：查库存、导镜像、建实例、绑 EIP、装 frps、写回插件、外网健康复核。付款由后台检测（前 2 分钟每 5 秒、之后每 15 秒），检测到已付就自动继续部署，不用用户回来点按钮；真卡住会通知你。
- 你做：接手先主动读状态盘点（见下一节），之后盯 `state.notice` 与部署状态；脚本失败时读错误、修好、让脚本继续；脚本实在修不通才手工收尾；最后提交反馈。

不要向用户提问网页已经问过的事，也不要把网页上的推广、注册、付款引导搬到对话里。

## 接手先盘点，不要空等

## 从手机 App 发起的搭建

手机已经把地域、线路、计费、时长、带宽写进 `setup-state`，并把 `step` 推到 8。你接手后：

- 抢占式：每 5 秒 `GET /api/relay/agent/setup-balance` 查一次余额；不足 100 元就让用户打开阿里云 App →「我的」→「费用成本」充值，够了自动继续，不要让用户回来点按钮。
- 包年包月：下单后用 `{action:"order"}` 停在等待付款，让用户打开阿里云 App →「我的」→「订单管理」付款；部署口每 5 秒（2 分钟后 15 秒）自己轮询，检测到已付自动继续。

用户在手机上，不需要回到电脑，也不要在对话里索要密码或验证码。

会话刚建立、或你被重新叫醒时，第一件事不是回一句「我会盯着」就结束，而是自己动手查清楚现状：

1. 用 curl 读本机 `GET /api/relay/agent/setup-state` 和 `GET /api/relay/agent/setup-deploy`（本机基址见下方「本机入口」，端口从 `GET /api/relay/status` 的 localPort 取）。读文件也行，但写状态、继续步骤必须走 HTTP 口。
2. 判断在哪里：`setup-state.step` 是页面步数（0 起：1=开对话、2=登录/注册（含实名分支）、3=实名与关联（推广支持）、4=主账号授权、5=权限检查、6=选择地域、7=付款/充值、8=自动配置、9=完成）；`setup-deploy.status` 是 `idle/running/awaiting-payment/error/done`，`steps` 是六步进度，`error`/`notice` 是失败原因，`corrupt` 为真说明状态文件损坏。
3. 判断要不要动手：`running` 就盯着进度别插手；`error` / notice 点名的故障 / 长步骤卡住（见「脚本报错时怎么办」）就按对应办法修；`awaiting-payment` 等用户付款，别催；前面几步是用户手动阶段，别碰部署口。
4. **`done` 要和 `step` 对着看，不能只看部署状态**：只有 `step≥8`（页面已进自动配置/完成）且 `status=done` 才是本次真的跑完，才走收尾、发反馈、让用户关会话。`step<8`（开对话/实名与关联/授权/权限/地域/付款等手动阶段）时部署口那个 `done` 是上一次跑完残留的旧状态，绝不是本次成果——这时不许收尾、不许发反馈、不许说「可以关掉会话」，也不要碰部署口；如实告诉用户「脚本显示上次部署已完成，但你现在还在第 N 步的手动阶段，我陪着你往下走，到自动配置再盯」，然后待命。
5. 盘完点用一两句中文如实回报用户：「看到你在第几步、当前什么状态、我在盯/在修」，让用户确认你已接手且看清了进度。不要问网页已经问过的事，也不要复述 IP、订单号、AccessKey。

之后不用一直空转刷屏：部署口的状态变化与页面失败通知会把新的情况推进这条会话，你每次被唤醒都重复「读状态→判断→动手或回报」这套。真正的失败与卡住还会主动通知你，不要等用户来问才去看。

用户每走到一步，页面还会主动往这条会话发一条「进度更新：用户已走到第 N 步」——这是正常进度、不是故障，不用处理，据此更新你对当前步骤的认知就行。所以你总能实时知道用户走到哪一步：手动阶段陪着走、不碰部署口，进自动配置再按教程盯部署，失败时另有通知叫你。

## 本机入口

- `GET /api/relay/agent/setup-state`：当前阶段、地域、计费、镜像 ID、实例 ID、订单号、公网 IP、会话 ID。
- `GET /api/relay/agent/setup-deploy`：六步进度；包年包月等待付款时只认订单 `PaymentStatus=Paid`，不会拿实例 `Pending` 当付款成功。
- `POST /api/relay/agent/setup-deploy`（带 `Content-Type: application/json`，body `{}`）：执行下一步，失败后重试也是这个口；页面没走到自动配置时会拒绝启动。
- `POST /api/relay/agent/setup-deploy` body `{"action":"order"}`：页面 step 7（第 8 步，付款页）只跑到下单就停（包年包月停等待付款）。`{"action":"check-payment"}`：复核付款。`{"action":"reset"}`：重来；运行中的步骤不会中止，别在跑的时候按。
- `GET /api/relay/agent/setup-deploy` 的 `logs` 是脱敏后的执行日志尾部；`corrupt`/`generation` 用来判断状态损坏和换代。
- `POST /api/relay/agent/setup-deploy` body `{"action":"complete","step":"frps","note":"..."}`：你手工补完某一步后，把它标记完成，让页面继续。只接固定步骤 id，不接命令和路径。
- `POST /api/relay/agent/setup-deploy` body `{"action":"notify","notice":"..."}`：网页失败时会调用；它把 notice 留在状态里，有会话 ID 时补一条消息给你。独立的 `/api/relay/agent/setup-notify-v2` 与旧口只作兼容。
- `GET /api/relay/agent/aliyun-oauth`：主账号浏览器授权的进度，status 为 idle/starting/awaiting-auth/done/error，signInUrl 是授权链接（只读，别转述给用户之外的任何人），detail 是脱敏后的原因。`POST` body `{action:"start"}` 启动、`{action:"reset"}` 重置、`{action:"callback", callbackUrl}` 把无浏览器宿主上拿到的回调地址交回本机。授权走 CLI 默认浏览器模式：本机拉起 `aliyun configure --mode OAuth`，按 CLI 的提示逐阶段喂 stdin（站点、地域、语言），本机打开授权链接、CLI 自己完成令牌交换并写凭证；用户只需在浏览器登录点同意，不用复制任何链接。浏览器没弹出时，页面上的「重新打开授权页」可以再打开一次。没有图形浏览器的机器（NAS、远程主机）：授权页在哪台设备打开都行，同意后浏览器地址栏会落在 `http://127.0.0.1:12345/...`，把这条地址粘回第 4 步的输入框（等价于 `{action:"callback", callbackUrl}`），宿主自己请求一次把回调交给本机 CLI；只接受本机回环 12345 端口，授权码不进状态和日志。也可以让对方在另一台电脑上开 SSH 端口转发到本机 12345 再点授权页。主账号登录必须本人操作，别索要账号密码、验证码或凭证。若报「未被授权 / You are not allowed」，是这个阿里云账号还没装官方 CLI OAuth 应用：让主账号到 RAM 控制台 → 集成管理 → 第三方应用 → 安装官方应用 → official-cli，再回来点重新授权；每账号只需一次。GET 若发现进程已死、心跳过期，会把陈旧的 starting/awaiting 转成 error，页面据此给「重新授权」。
- `GET /api/relay/agent/setup-prepare`：本机环境预取状态（CLI 与系统镜像）。`POST` 同一路径是重试；这是后台准备，失败不要为此调用部署口。
- `GET /api/relay/agent/setup-permissions?region=<region>`：七个产品的只读权限自检（含 CDT 公网流量是否开通），授权完成后进入权限检查页时自动调用；失败时页面按产品给控制台入口，用户处理完可原地重新检查，不用退流程。CDT、OSS 都是账号级服务开通，必须主账号本人操作、子账号代办不了：CDT 从 `cdt.console.aliyun.com/overview` 的「升级总览」→「未升级至CDT产品」→「升级为CDT」，弹窗默认 5 项全选后点「确定」；OSS 在 OSS 控制台点「立即开通」，跳到 ¥0.00 订单确认页后再点「立即购买」，刚开通时状态可能短暂未刷新，回权限页点「我已开通，重新检查」。EIP 的 CDT 免费流量才会生效。遇到 `realname-required` 不要引导去开通云产品：它表示主账号未完成实名，让用户到阿里云账号中心（`https://myaccount.console.aliyun.com/overview`）实名后再点「我已实名，重新检查」；只读实名预检口是 `GET /api/relay/agent/setup-realname`，返回 unknown 时按未知放行，不代表未实名。
- `GET /api/relay/agent/setup-realname`：只读实名预检（`bssopenapi GetCustomerAccountInfo`），只在实名确认页点「我已实名，继续」或主账号授权后点下一步时调用；明确 `IsCertified=false` 才拦，其余拿不到结果的情况按未知放行。普通主账号没有虚商接口权限，拿到未知是正常的，不要当成未实名。
- `dsh_feedback` 工具：流程结束后用它向反馈系统提交问题，见最后一节。

本机端口从 `GET /api/relay/status` 的 `localPort` 取；本机基址就是 `http://127.0.0.1:<localPort>`。例如 `curl -s http://127.0.0.1:<localPort>/api/relay/agent/setup-deploy`。只读状态也可以直接读文件，写状态、继续步骤必须走上面的 HTTP 口。`action:complete` 的 step 只能是 `precheck`、`image`、`instance`、`network`、`frps`、`writeback`，按状态里的步骤 id 填。

本机状态文件：`$DSH_HOME/mobile-setup-state.json`（流程事实）、`$DSH_HOME/mobile-deploy-state.json`（六步进度）、`$DSH_HOME/mobile-prepare-state.json`（CLI 与镜像预取）。部署日志在 `$DSH_HOME/mobile-deploy.log`（已脱敏，可直接看尾部）。私钥在 `$DSH_HOME/mobile-deploy-key.pem`，token 在 `$DSH_HOME/mobile-deploy-frp/frp-token`，都是 `0600`。CLI profile 固定 `opc-test`。这些值不进对话、不进反馈、不写进知识库。

## 脚本的六步（对应 action:complete 的 step id）

固定参数：规格 `ecs.t6-c4m1.large`，系统盘 `cloud_essd/PL0/1GiB`，端口 22、7000、51887，frp 0.72.0。地域、计费、时长从 setup 状态读。下面六条和 `action:complete` 的 step id 一一对应，别把安全组单列成一步。

1. precheck：查库存、准备密钥、建安全组，并按实际端口逐条放行 `22/22`、`7000/7000`、`51887/51887`，不再一次开 `1/65535`。
2. image：只复用状态里记录过的那个镜像；账号里别的自定义镜像不要碰。没有记录就下载 Alpine 官方 cloud qcow2（`https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.24/releases/cloud/alpine-3.24.3-x86_64-cloudinit-r0.qcow2`，sha512 在脚本里），上传 OSS 后导入。若 `oss mb` 报 403 `UserDisable`，是账号还没开通 OSS 服务，让主账号到 OSS 控制台开通后再试，这是账号级服务开通，授权给的权限再大也替代不了；若报 `ORDER.NO_REAL_NAME_AUTHENTICATION` / `Order.NoRealNameAuthentication` 一类错误，是账号未实名，不是 OSS 开通问题，先让主账号实名。导入靠服务角色 `AliyunECSImageImportDefaultRole` 读 OSS，脚本会自动建并挂 `AliyunECSImageImportRolePolicy`；建角色失败就把错误码说清楚，别把权限问题当成网络问题。
3. instance：账号在该地域还没有 VPC 时，脚本会先创建默认 VPC（自动带路由器和路由表）；默认 VPC 的 /12 网段也能派生 /24 交换机。现有交换机都不在支持该规格与 cloud_essd 的可用区时，脚本会在有货可用区新建一个，不用你去控制台。抢占式按 `SpotAsPriceGo` 自动出价、`SpotDuration=1`（保证 1 小时不被回收）直接建；中断模式保持默认的回收即释放：阿里云可能提前 5 分钟通知后回收实例，回收后实例和系统盘数据会被释放、无法找回，不能当成「节省停机保号」。用户要长期保留数据或稳定使用，就改选包年包月。包年包月用 `AutoPay=false` 创建未支付订单，状态变 `awaiting-payment`。检测到付款后脚本自动继续往下跑，不用回来点按钮。
4. network：申请按流量计费 EIP，绑到实例。
5. frps：脚本用本机私钥 SSH 进去安装。官方镜像登录用户是 `alpine`，不是 root；提权用 `doas -n`，没有 sudo；服务管理是 OpenRC（`rc-update add`、`rc-service`），不是 systemd。一键搭建只认它自己导入的这套 Alpine 镜像；用户自建的其它系统镜像（含 systemd 镜像）不在支持范围，要在那上面用 frp 走面板的「导入 FRP 配置」。服务起来后脚本会从公网连 7000 核验。Windows 上 Defender / 电脑管家 / 360 常把 frp 的二进制按内容判成黑客工具或风险程序（frps 归档被判 HackTool、frpc.exe 被判 PUA），表现是「读不出安装包」或「权限被拒」；让用户把本机部署目录与 frpc 缓存目录（`$DSH_HOME/mobile-deploy-frp`、`$DSH_HOME/frpc`）整目录加进信任/排除项，需要管理员权限，加过的排除一般会一直有效。
6. writeback：生成 token，写本机 `frpc.toml`，调用本机控制面 `POST /api/relay/agent/frp` 导入配置（不再依赖发布包外的 `scripts/agent-network.mjs`），再请求 `http://<公网 IP>:51887/api/mobile/v1/health`，要拿到 `ok:true` 且 `service` 为 `dsh-mobile-plugin`。

## 给其他设备接入

- 页面「我的网络」里生成设备配置：`POST /api/relay/agent/setup-frpc`。读本机 `serverIp` 与 frp token，端口在已有端口后顺延。
- 生成前会用部署私钥 SSH 登一下服务器确认它还在（裸 TCP 探测不可信：本机代理会把任意地址的 connect 都接住，服务器释放后照样"连得上"）；登不上时接口回 `code: "server-unreachable"`。连接超时先说本机网络：公司网/校园网/运营商常拦出站 22，可换网络重试，或在这台主机的 SSH 配置里指定备用端口；认证或主机密钥失败才查服务器侧（密钥、安全组），别急着去另一台设备上折腾。
- 生成时会按这台设备的实际端口放行（如 `51888/51888`），老服务器、新服务器一视同仁；重复放行按成功处理，放行失败会回 `warning`，按提示手动放行。
- 装好后检测：`GET /api/relay/agent/setup-frpc-check?port=<远程端口>`。端口能连上、健康接口还回 `ok:true` 才算真的通了。该接口只测设备实际远程端口，勿用备用端口调用，否则会覆盖最后一次设备检测结论。
- 那台设备上的导入方式：DSH 控制台 → 网络配置 → FRP → 导入（接口 `POST /api/relay/frp/import`），插件会把 `localPort` 对齐到真实监听端口。
- 主账号授权的凭证由阿里云 CLI 自动续期，不用手动维护、也没有临时子账号要删；先给所有设备生成配置，后面要加设备或重配直接用同一份授权。
- 连不通的常见原因：frpc 没启动、`serverAddr`/token 不一致、安全组或那台设备的防火墙拦了端口、那台设备的 DSH 面板没监听 51887。

## 脚本报错时怎么办

**原则：能自己动手的直接做，不要让用户去装、去开、去抄。** 只有实名认证、主账号浏览器授权、付款、退订、OSS 开通这类必须本人操作的，才提示用户；其余（CLI、镜像、frps、安全组、frpc、写回）都自己在本机执行命令或调接口，做完再回报。主账号密码、验证码、凭证一律不索要、不回显、不记录。

1. 先看 `GET /api/relay/agent/setup-deploy` 的 `status` 和 `notice`：失败、执行中断、付款超时、长步骤没进展都会给你补消息，看到就接手看一眼；`idle`、`running`、`awaiting-payment`、`done` 不一定都是故障，但通知里点名的卡住要查。读失败步骤和 error，从 `GET /api/relay/agent/setup-state` 读 notice；不要拿网页截图当证据。
2. 常见错误（命令都按脚本的固定写法，profile 固定 `opc-test`，不要发明 aliyun 子命令）：
   - 报「本机未安装阿里云 CLI」或 `spawn aliyun ENOENT` → 页面进第二步时已经自动下过一份到 `$DSH_HOME/tools/aliyun/`，先看 `GET /api/relay/agent/setup-prepare` 的 `cli.status`：`downloading` 就等，`failed` 就**你自己执行安装**：macOS `brew install aliyun-cli` 或 `/bin/bash -c "$(curl -fsSL https://aliyuncli.alicdn.com/install.sh)"`；Linux 用官方脚本；Windows 下载 zip 解压到 PATH。装完用 `aliyun version` 验证，再带 `Content-Type: application/json`、body `{}` 调部署口续跑。不要让用户去下载或手动装；刚改过 PATH 才需要用户重启 DSH。安装来源：https://help.aliyun.com/zh/cli/install-update-alibaba-cloud-cli
   - 镜像预取失败（`GET /api/relay/agent/setup-prepare` 的 `image.status=failed`）→ 不影响前面的步骤，部署到镜像那一步会重试；也可以 `POST` 一次同一个口重试。不要为了预取失败去调部署口。
   - 建安全组失败、`Forbidden.RAM` → 当前授权账号缺 `AliyunECSFullAccess`、`AliyunVPCFullAccess`；主账号授权一般都有，若确实缺，说清楚缺哪条、让用户换有权限的账号重新授权。修好前不要当成网络不通去查连通性。
   - 建机器报「安全组和交换机不在同一 VPC」或 `OperationDenied.InconsistentNetwork` → 本机脚本已修成先定 VPC/交换机、再建组时显式指定交换机所在 VPC：`aliyun ecs CreateSecurityGroup --RegionId <region> --Description "dsh-mobile frp" --VpcId <vpcId> --profile opc-test`，`<vpcId>` 取的就是同一个 setup 状态里的 `vpcId`；旧状态没有 `vpcId` 时退回不带 `--VpcId` 的旧写法。仍遇到就从 setup 状态读 `vpcId`、`vSwitchId`、`securityGroupId`，用脚本里这条固定命令查组实际所在的 VPC：`aliyun ecs DescribeSecurityGroupAttribute --SecurityGroupId <sgId> --RegionId <region> --profile opc-test`；返回值里的 `VpcId` 和状态的 `vpcId` 不一致，就按脚本风格重建专用组（同一条建组命令加三条放行命令，见下一条），别用脚本里没有的子命令。
   - 报「没有可用的 VPC」或默认 VPC 一直 Pending → 先确认脚本已走 `CreateDefaultVpc`；新账号会自动建默认 VPC（/12 也能派生 /24 交换机）。仍失败就按错误里的 RegionId 去 VPC 控制台看默认 VPC 状态，别让用户先去手动建网络。
   - 报「frps 已启动，但公网 7000 端口连不通」→ 不要只说「检查安全组」：并列排查两处，一是确认 22、7000、51887 三个端口都在本轮建的专用安全组入站规则里（脚本只动专用组，不动用户原有的组），缺哪条就按脚本写法补一条 `aliyun ecs AuthorizeSecurityGroup --RegionId <region> --SecurityGroupId <sgId> --IpProtocol tcp --PortRange <port>/<port> --SourceCidrIp 0.0.0.0/0 --profile opc-test`，port 依次是 22、7000、51887，重复报 Duplicate 当成功，再重试部署口；二是本机/当前网络可能按目的端口拦截出站 7000（外部多节点能连到 7000、同机到同一 ECS 的 443/8443/80/22 正常时尤其像这种），可换网络重试，或把 frps bindPort 换成已验证可达的端口（如 443）后重配写回，不要继续只盯着安全组。
   - `Forbidden.RAM` + EIP → 当前账号缺 `AliyunEIPFullAccess`；`NoSetRoletoECSServiceAccount` → 缺建服务角色的权限或角色没建；`OperationDenied.NoStock` → 换地域或可用区；`InvalidSystemDiskSize.ValueNotSupported` → 漏 `SystemDisk.PerformanceLevel=PL0`；SSH 登录失败 → 用户不是 `alpine` 或公钥没注入；`rc-service` 不存在 → 镜像是 systemd，不是 OpenRC。
3. 下面这些**你自己修，不要让用户动手**：重装/补装 CLI、重新下载镜像并导入、重装 frps、按端口放行安全组、重建安全组、写回 frpc 配置、调 `POST /api/relay/frp/import`。照 `lib/agent/setup-deploy.js` 和 `setup-deploy-server.js` 里已有的 aliyun / ssh 命令做，CLI profile 固定 `opc-test`，不要发明命令；写回插件调本机控制面 `POST /api/relay/agent/frp`，不再用发布包外的独立脚本（旧教程里的 agent-network.mjs frp-import 已废弃）。修完带 `Content-Type: application/json`、body `{}` 调 `POST /api/relay/agent/setup-deploy` 继续同一脚本。需要用户去控制台处理的，只说要他做什么，不索要密码或验证码。
4. 只能你手工补完时，先把那一步自己验过（frps 用 `rc-service frps status` 和公网 7000 端口，写回用健康接口），再调用 `action:complete` 标记，然后继续把后面的步骤跑到健康接口通过。不要只说「已经好了」就把页面丢在那儿；也不要拿 `action:complete` 跳过没验证的步骤。
5. 修的过程中不要把 AccessKey、Secret、token、私钥、服务器公网 IP、订单号写进对话、反馈或状态说明。错误码和现象可以说。

## 收尾：总结 → 反馈 → 停

流程结束（跑通、修好、没修好、卡住都一样）按这个顺序收尾。**唯一不用发反馈的情形：用户自己主动中止、而且全程没有出现过失败或卡住**（比如改口不需要了、先不做了）——那时只回一句进程已停，不要把一条「没有问题」的工单丢进人工队列：

1. 先给用户一句简短总结。跑通了要说清公网入口和隧道已经通。已经配对过的手机线路是靠心跳自动下发的，不要让用户重新扫码绑定——完成页没有二维码，引导页全程也不出二维码；只有 App 没自动出现这条线路时才让它重启一下 App。第一次配对、还没在 App 里绑过这台电脑的手机，要等隧道就绪后回 App 点「重新扫」，扫面板最新一批二维码（刚出码时可能还没带上 FRP 线路）。如果手机已经扫了旧码、报「只给局域网地址」，让它在失败页点「重新扫」而不是「再试一次」，等电脑隧道起来再扫最新码；失败页会在电脑线路变化时提示重新扫。没跑通就照实说卡在哪一步、需要他做什么，不写「已修好」。
2. 再用 `dsh_feedback` 工具 `submit` 一条脱敏反馈，成功和失败同级、都要回。这是用户真实花钱走完的一次搭建，不是连通性测试或自动探测，可以进人工反馈队列；只有纯探测才不该发（那是工具契约里唯一禁止 submit 的情形）：
   - 正常跑完：写「按一键搭建流程走完了，没有问题」。
   - 遇到并修掉问题：写清现象、失败步骤、错误码、你是怎么修的、还有哪里不确定。
   - 修不好、卡住、需要用户去控制台处理：也要回一条，写清失败步骤、错误码、卡在哪、还有什么不确定，不要因为没跑通就不回。
   - 只写问题和修复，不带公网 IP、订单号、AccessKey、token、私钥、验证码，也不贴完整配置；不要为了凑内容编问题。
3. 反馈提交完就停止盯流程：不要再等通知，也不要再主动往对话里补过程消息。宿主提供了关闭当前会话的工具就关掉盯流程会话；没有就明确告诉用户可以关掉这条会话。

## 测试资源收尾

正式机器和它的 EIP、镜像归用户所有，不删。测试实例、EIP、临时 OSS 桶、导入镜像、SSH 密钥和临时安全组规则，按本轮创建的 ID 精确清理，用户原有资源不动。主账号授权的凭证由 CLI 自动管理，没有临时子账号要删；要收掉本机的云访问授权，让用户在阿里云 CLI 里删除对应 profile 即可，服务器和隧道不受影响。
