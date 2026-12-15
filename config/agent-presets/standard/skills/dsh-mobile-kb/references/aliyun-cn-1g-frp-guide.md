# 阿里云国内站 1G 小机 + frp 自建网络：给 AI 的执行教程

这份教程让 AI 代替用户完成所有技术操作，把用户实际动手的部分压到最低：注册、实名、付款、充值这几件涉及身份和钱的事必须由用户本人完成，AI 只给截图和点击指引；拿到一个仅限测试用的 RAM 子账号凭证后，AI 通过命令行完成开机器、传镜像、绑 IP、装 frps、把隧道写回 DSH 插件。

目标结果：用户在阿里云国内站有一台包年包月的 1G 盘小机，上面跑 frps；用户电脑上的 DSH 插件通过 frp TCP 直连到这台机器，手机离开局域网也能连回电脑。全程不需要域名，也不需要用户去 VNC 里敲命令。

## 推广链接：先问，不强制

这是可选的；用户说「走」才发链接，说「不走」就直接进控制台。话术要平实：走这个链接注册下单，作者能拿到阿里云官方的一小部分推广返佣，不影响用户价格和功能；不走也完全没问题。

推广链接是阿里云云大使的专属链接：`https://www.aliyun.com/minisite/goods?userCode=ze2wkbeo`。它落地是「云小站」活动页，不是注册页，但在页面里能登录和注册。

- 新用户：从这个链接进去注册，**用手机号加验证码注册，不要用支付宝或淘宝第三方登录**；注册完保持登录，立刻再点一次同一个链接，才算建立 90 天关联和注册保护期。
- 已有账号：先登录，再点一次链接，即建立 90 天关联。
- 用户挂海外代理或人在海外时，关联可能无效；云大使只认中国站用户和中国网络环境。
- 我们这边要在云大使后台「关联用户」里确认关联还在，再让用户下单。用户实名后关联消失就停，说明是同人账号或不可关联用户，继续下单也没有返佣。
- 返佣按云资源产品实付金额算，168 元大约 42 元，30 天审核后到账；同人、全额退款、非返利产品都不算。不要在教程里向用户承诺固定金额。
- 登录页不能内嵌进我们的页面：阿里云登录页 `Content-Security-Policy` 的 `frame-ancestors` 只允许阿里云及少数合作域名，不含我们的本地面板或站点。网页点击后开新窗口或新标签跳过去，不要再尝试 iframe。

## 适用范围与必须说清的取舍

- 只针对**阿里云中国站**。国内站有 5 年 168 元的 1G 盘配置，云大使返佣也是国内站体系。国际站同规格 5 年约 47 美元，轻量最低 3.5 美元/月但硬盘 20G、带宽 4Mbps，都没有这个价格；云大使返佣不覆盖国际站。
- CDT 每月免费额度共 220GB，但其中中国内地只有 20GB、非中国内地 200GB，按账号算、只算出方向；国内这台机器能免的是 20GB，超出后内地示例价约 0.8 元/GB，海外是阶梯价。香港、新加坡等海外节点延迟和价格完全不同，五年 168 的价格不存在。必须让用户自己选择地域，并如实说明流量和价格，不替用户默认选成都。
- 香港同规格五年价格要单独核，不套用国内 168。公开价目里国际站香港 `ecs.t6-c4m1.large` 的多年档明显高于国内，量级是几百元而非 168，且实例、云盘、带宽分开算；最终以用户看到的下单页为准（[国际站 ECS 价目](https://www.alibabacloud.com/zh/product/ecs-pricing-list/zh)）。教程第一页必须把「国内便宜但每月只有 20GB 免费流量」和「海外流量多但机器贵」摆在一起让用户选。
- 用户本地账号可能没有库存。开机器前必须查库存，查不到就换地域或可用区，不硬下单。
- AI 不持有用户的主账号密码，不把 AccessKey 写进对话、教程、日志或状态文件。凭证只在网页表单里短暂出现，由本机接口写入 CLI 配置。
- 付款必须由用户本人点击完成。AI 可以创建未支付订单并把链接交给用户，绝不代付。

## 用户必须自己完成的四件事

### 1. 注册与实名

按上一节先问推广链接，用户选走就从链接开始。注册和实名由用户自己完成，AI 只发入口和截图，不代办、不索要验证码。

### 2. 选择地域

先让用户选国内还是海外，再查地域。不要靠 IP 判断用户在哪：代理软件会让定位失真，就算 IP 显示中国也不知道用户想离哪近。AI 可以在新对话起来时先做一次 IP 归属预查并存为提示，但页面仍要问「你在哪个省市、想让服务器离哪近」，再给三四个候选地域让用户挑。IP 结果只作参考，不替用户决定。截图 `aliyun-setup-assets/02-新购页-自定义配置.webp` 展示的是成都地域、ecs.t6-c4m1.large、自定义镜像、1G ESSD PL0、不分配公网 IP、5 年实付 168 的完整购买页；它只是示例，不是默认值。

### 3. 创建 RAM 子账号

按下面的顺序引导用户，一次只说一步。每一步都配对应截图。

1. 登录阿里云控制台，点右上角头像。入口叫「访问控制」，不是「RAM」。截图：`aliyun-setup-assets/03-控制台头像菜单.jpg`。
2. 进入 RAM 访问控制后，左侧「身份管理」下点「用户」。截图：`aliyun-setup-assets/04-RAM概览.jpg`、`aliyun-setup-assets/05-用户列表.jpg`。
3. 点「创建用户」。登录名称填 `dsh-<随机后缀>`，显示名称填 `DSH自动化`。截图：`aliyun-setup-assets/06-创建用户空表.jpg`。
4. 页面下方的访问配置里，**不要勾「使用控制台访问」**，勾上「使用永久 AccessKey 访问」，再勾「我确认必须创建 AccessKey」。截图：`aliyun-setup-assets/07-创建用户已填.jpg`、`aliyun-setup-assets/08-安全验证.jpg`。
5. 验证身份后，立刻点「保存结果」，把凭证文件存到本地；AccessKey Secret 只显示一次。截图：`aliyun-setup-assets/09-创建成功-AccessKey.jpg`。
6. 回到用户列表，点刚才的用户 →「权限管理」→「新增授权」，勾选六个策略：`AliyunECSFullAccess`、`AliyunOSSFullAccess`、`AliyunVPCFullAccess`、`AliyunBSSReadOnlyAccess`、`AliyunEIPFullAccess`、`AliyunRAMFullAccess`。截图：`aliyun-setup-assets/12-用户详情-权限管理.jpg` 到 `aliyun-setup-assets/15-授权完成.jpg`，第六个 RAM 权限见 `aliyun-setup-assets/29-勾选六个策略.jpg`。漏掉 EIP 策略会导致申请公网 IP 报 `Forbidden.RAM`；漏掉 RAMFullAccess 则脚本建不了镜像导入服务角色，只能由主账号去控制台做。RAMFullAccess 权限较大，靠流程结束删除这个临时子账号收口。

### 4. 在网页里填写命令行凭证

AI 预先在本机装好阿里云 CLI 并开好终端，但**不要运行交互式 configure**。用户在网页这一步填 AccessKey ID 和 AccessKey Secret，网页通过本机接口直接写入 CLI 自己的配置文件，写完立即清空页面上的 Secret。

Secret 不进对话、不进状态文件、不写日志、不进进程参数，只落到本机 CLI 配置文件并设为 `0600`。页面只回显「已写入本机 CLI 配置」，不回显内容。地域用页面确认的地域 ID，配置名固定 `opc-test`。

## 网页端交互契约

所有需要用户「点一下 / 确认一下 / 去看一眼」的动作都在网页端完成，不让 AI 在对话里发提问卡。网页是统一入口，用户在页面上点按钮，页面把结果和状态编号送进 AI 对话；AI 只执行和回报，不重新发明问法。用户不需要从网页回到对话再发一遍内容。

网页阶段固定为：等待首次点推广链接 → 等待注册后二次点链接 → 等待实名 → 等待选择地域 → 等待创建 RAM 子账号与权限 → 等待终端密钥配置 → 等待创建机器 → 等待付款 → 自动配置中 → 完成。每阶段只显示当前要用户做的事和当前进度。

用户点击按钮时，页面把「用户已完成这一步」和状态编号写进对话 prompt。AI 收到后更新本机状态，继续下一步，并把新阶段写回状态文件。重进页面时读同一份状态，接着上次的位置显示，不从头问一遍。

AI 对用户只说大白话，不抛 API 名、参数名和报错码。每一步长动作都要先报阶段和大概耗时，过程中定期简短汇报，不要静默等到结束。推荐话术：

- 「现在下载系统镜像，大约 170MB，一般一两分钟，我会隔一会儿报一次进度。」
- 「镜像传好了，正在导入成阿里云里的系统盘，这一步通常几分钟。」
- 「机器开出来了，正在装 frp，装完我就把隧道接好。」

阶段固定为：推广链接 → 实名 → 账号与凭证 → 镜像准备 → 建机器 → 付款 → 公网与端口 → 装 frps → 写回插件 → 完成。用户只需要知道「进行到哪、还要多久、下一步要他做什么」。

关联是否建立、是否实名，AI 没有公开接口可查。网页按钮只代表用户说自己完成了；真实关联由云大使后台或最终下单结果兜底。不能写成「AI 自动确认关联成功」。付款同理：AI 创建未支付订单后停在「等待付款」，用户点「我已付款」后 AI 再轮询实例状态。

本机状态文件记录：阶段、地域、镜像 ID、实例 ID、订单号、公网 IP、frp 端口、已生成的第二台设备配置编号。**不记录** AccessKey、AccessKey Secret、token、私钥、密码、验证码。状态文件只服务页面续接和进度展示。

用户中途离开再回来，页面读状态文件：进行中就停在那一页，完成了就显示完成页，不重新走引导页。AI 对话只发固定短句，例如「已进入地域选择页，按页面提示选就行」，不把整段流程搬到对话里。

确定性的活优先交给脚本：查库存、查价、上传镜像、导入镜像、建实例、申请 EIP、装 frps、写回插件都走命令行脚本，脚本失败或遇到规则变化时由 AI 读错误、翻译给用户并兜底处理。脚本不持有页面状态，只读本机 CLI profile；私钥和 token 不落脚本参数。

## AI 的只读预检

拿到凭证后先只读检查，不创建任何资源。

1. `aliyun configure list --profile opc-test` 确认 profile 有效、地域和语言正确。
2. `aliyun ecs DescribeRegions`、`aliyun ecs DescribeImages --ImageOwnerAlias self` 看地域和已有镜像。
3. `aliyun ecs DescribeAvailableResource` 查候选可用区的实例规格库存。库存查询只能证明规格有货，不能证明特定镜像和 1G 盘一定能用，最终以 DryRun 为准。
4. `aliyun bssopenapi QueryAccountBalance` 查余额。按量付费测试需要至少 100 元余额；包年包月不需要。
5. `aliyun ecs RunInstances --DryRun true` 用最终参数做一次 DryRun。`DryRunOperation` 表示参数校验通过；`OperationDenied.NoStock` 表示无库存；`InvalidSystemDiskSize.ValueNotSupported` 通常是漏了 `SystemDisk.PerformanceLevel=PL0`。

## 镜像准备

不使用 ISO 加 VNC 的路子。制作或下载已经带 cloud-init、sshd、密钥登录的 qcow2 镜像，本地验证 SHA256 后上传到与实例相同的地域。不要把 GitHub Release 当作唯一来源：国内从 GitHub 拉镜像经常不稳定。优先由我们自己的下载站分发镜像，AI 从那里下到用户电脑再传 OSS；OSS 的 AsyncFetch 已不支持新开通，不要依赖它跳过用户电脑。

已验证可用的镜像要求：

- qcow2 虚拟大小正好 1 GiB；
- cloud-init 可用，首次启动能注入密钥；
- root 可直接用密钥登录，或者镜像文档指定的非 root 用户能提到 root（Alpine cloud 镜像用 alpine 用户登录、`doas -n` 提权，不是 root+sudo）；
- BIOS 或 BIOS+UEFI 双模式，避免引导失败。

默认镜像用 Alpine 官方 cloud qcow2（x86_64、cloudinit、BIOS），走国内清华源下载：`https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.24/releases/cloud/alpine-3.24.3-x86_64-cloudinit-r0.qcow2`，sha512 取自同目录的 `.sha512` 文件，下载后先校验再上传。ISO 安装盘不能导入 ECS，必须用 qcow2。上传到 OSS 后调用导入镜像接口，参数使用 `DiskDeviceMapping.1.Format`、`OSSBucket`、`OSSObject`、`DiskImageSize=1`。

**镜像导入授权**：ECS 导入镜像时不是用调用者的 AK 读 OSS，而是扮演账号里的服务角色 `AliyunECSImageImportDefaultRole`（角色名固定，写错就失败）。没这个角色会报 `NoSetRoletoECSServiceAccount` / `InvalidOperation.CloudBoxImageImportRoleRequired`，给 AK 挂 `AliyunOSSFullAccess` 也没用。脚本会在导入前用 CreateRole 建这个角色（信任策略里 Principal 是 `ecs.aliyuncs.com`），再 AttachPolicyToRole 挂系统策略 `AliyunECSImageImportRolePolicy`；前提是子账号已按上一步挂了 `AliyunRAMFullAccess`。若这个角色已存在则直接复用，不重复建。

导入完成后立即按镜像 ID 查状态，并确认 system disk 是 1 GiB、cloud-init 可用。账号里若已有可用的 1G 自定义镜像则直接复用，不重复下载、也不需要上述授权。

## 开机器

页面第一页就让用户选「包 5 年」或「按量付费」。包 5 年便宜稳定，但要用户自己付款；按量付费先充值，按小时扣费，测试或临时用更灵活。抢占式更便宜但可能因库存或价格被回收，不能当长期线路，页面要写清这一点。两条路的技术参数完全一致，只有计费和付款不同。

固定参数：

- 实例规格：`ecs.t6-c4m1.large`（2 vCPU / 0.5 GiB）；
- 系统盘：`cloud_essd`，`PL0`，`1` GiB；
- 镜像：上一步导入的自定义镜像；
- 登录凭证：API 创建的 SSH 密钥对，私钥只落在本机并设为 `0600`；
- 公网：创建时**不分配公网 IP**，实例起来后单独申请 EIP 并绑定；
- 安全组：放行 SSH 的 22、frps 控制口 7000、隧道口 51887；
- 网络：VPC 和交换机用该地域的默认项或用户指定项。

按量测试时，实例创建后申请 EIP 并绑定，然后 SSH 进去验证系统能登录（默认 Alpine 镜像用 `alpine` 用户，不是 root）。按量测试会产生少量费用，测试完立即释放。

正式包年包月下单时，用 `InstanceChargeType=PrePaid`、`PeriodUnit=Month`、`Period=60`、`AutoPay=false` 创建未支付订单，把付款入口交给用户。命令行拿不到独立的支付链接，引导用户到控制台「费用与成本 → 我的订单」，按订单号搜索，看到「未支付 ¥168.00」后点支付，截图见 `aliyun-setup-assets/16-我的订单-未支付.jpg` 和 `aliyun-setup-assets/17-订单详情-5年168.jpg`。用户付款后轮询实例状态，从「未支付」变为运行中再继续。查价接口对 1G 系统盘会报参数不支持，实际价格以购买页和订单页为准；不要拿按量小时价或公开刊例价冒充成交价。

## 服务器侧安装 frps

默认镜像是 Alpine cloud qcow2：SSH 用户是 `alpine`（不是 root），用 `doas -n` 提权到 root，没有 sudo。 Alpine 用 OpenRC 而不是 systemd，没有 `systemctl`；如果用的是自带 systemd 的自定义镜像（例如之前手动配过的 `apline`）才走 systemd。

Alpine 上 SSH 登录后执行：

- `doas -n apk add --no-cache curl tar ca-certificates`；
- 下载 frp 0.72.0 的 Linux amd64 发布包，`doas -n install -m 755` 把 `frps` 放到 `/usr/local/bin/`；
- 写 `/etc/frp/frps.toml`：`bindPort = 7000`，`auth.method = "token"`，`auth.token` 用本地生成的随机串；
- 写 OpenRC 服务 `/etc/init.d/frps`（`command=/usr/local/bin/frps`、`command_args="-c /etc/frp/frps.toml"`），`doas -n chmod +x` 后 `doas -n rc-update add frps default`、`doas -n rc-service frps start`；确认服务状态与版本 0.72.0。

systemd 镜像则在 root 下写 `/etc/systemd/system/frps.service`（`Restart=always`），`systemctl enable --now frps`。两种镜像二选一，按实际系统选对应写法，不要混用。

令牌只在服务器和本机之间使用，不写进教程、不贴进对话、不提交到仓库。

## 把隧道写回 DSH 插件

插件提供本机 agent 配置入口，宿主层匿名但保留 `localOnly` 守卫，跨站和中转代转请求进不来。运行插件目录下的本机配置助手：

```bash
node /path/to/dsh-mobile-plugin/scripts/agent-network.mjs frp-import ./frpc.toml
```

其中 `frpc.toml` 内容按镜像和实例信息生成：

```toml
serverAddr = "<服务器公网 IP>"
serverPort = 7000
auth.method = "token"
auth.token = "<与 frps.toml 相同的令牌>"

[[proxies]]
name = "dsh-mobile"
type = "tcp"
localIP = "127.0.0.1"
localPort = 51887
remotePort = 51887
```

助手会自动探测宿主端口，导入配置并复核状态。成功的判据是返回里 `frp.running` 为 true，且 `remoteAddress` 为 `<服务器公网 IP>:51887`。再直接请求 `http://<服务器公网 IP>:51887/api/mobile/v1/health`，应返回带 `service`、`instanceId`、`apiVersion` 的 JSON。

同一个入口还能写自建中继地址和手填直连地址，调用时只接受白名单字段；注册密钥、配对策略、端口等敏感字段不接受。凭据类入口如 ZeroNews、命名 Cloudflare、节点小宝尚未开放给 agent，遇到这些方案时如实告诉用户需要在面板手动配置，不能冒充已经完成。

## 服务器归用户所有

服务器和公网 IP 都是用户账号下的资源，归用户所有，不是插件的私有资产。AI 交付时必须把服务器公网 IP 告诉用户，并说明登录方式：开机器时用 API 生成 SSH 密钥对，公钥注入服务器，私钥只留在用户本机并设为 `0600`。用户自己在其他设备上要用服务器，可以复制这把私钥，或以后自己在控制台设密码；AI 不设 root 密码、不把密钥写进对话、教程、仓库或任何日志。

后续维护也不需要用户再找账号密码：同一台电脑上的 AI 用本机私钥 SSH 进去，就能升级 frp、查日志、重启服务。frp 升级按服务方式处理：`apt update` 后替换 `/usr/local/bin/frps`，`systemctl restart frps`，再用管理口和隧道健康接口复核。任何更换密钥、删服务器、改安全组的动作都必须先问用户，不能替用户决定。

## 第二台设备接入

一条 frpc 配置默认只服务一台电脑。用户要在另一台设备上用同一个 frps，必须由当前设备的 AI 生成第二份配置：换一个唯一的代理名和远端端口，服务端安全组放行新端口，token 沿用，然后把 TOML 文本给到网页，用户复制到另一台设备的移动端插件面板导入。

生成前要读本机状态里已经用过的远端端口，避免和第一台撞车；生成后把新端口记回状态。网页提供「为另一台设备生成配置」入口，点击后由当前设备的 AI 执行，页面展示配置文本和「复制」按钮。用户拿到的只是配置文本，不含服务器私钥；第二台设备用自己的本机配置导入，不共享私钥。

## 收尾与费用

收尾是强制步骤，不是可选项。AI 结束前必须按下面清单逐个核对，不能只凭「应该删了」：

1. 按实例 ID 查测试实例，确认返回空，不要只看列表缓存。
2. 查 EIP 列表，确认测试申请的那个 `AllocationId` 已经不存在；用户自己的 EIP 不要动。
3. 查 OSS 桶列表，确认临时桶数量为 0。
4. 按镜像 ID 和快照 ID 查，确认本次导入的镜像和快照都不存在；用户原有的镜像和快照保留。
5. 确认临时加的安全组规则已撤销；流程结束后引导用户删除本次创建的 RAM 子账号，这是最后的安全收尾。
6. 正式订单付款后，重复服务器侧安装和写回插件两步，不再重复实名和建子账号。

只有用户明确拥有的那台正式机器和它的资源可以留下；任何测试资源不许留到结束。子账号删除后，本机 CLI 配置里的 AccessKey 立即失效，但 frps 和插件隧道已经配置完成，不依赖它继续运行；以后要用 API 维护，临时重建一个子账号即可。过程中的基本安全约束仍要守住：Secret 不进对话和状态文件，只写本机 CLI 配置；但不要为了过度安全拖住正常流程，最后删账号就是收口。

## 常见失败

- `Forbidden.RAM` + `vpc:AllocateEipAddress`：漏了 `AliyunEIPFullAccess`。
- `InvalidSystemDiskSize.ValueNotSupported`：没传 `SystemDisk.PerformanceLevel=PL0`。
- `OperationDenied.NoStock`：地域或可用区没库存，换地域重试。
- 按量下单报余额不足：账户可用余额不足 100，包年包月不受此限制。
- 自定义镜像能开机但没有 SSH：镜像没有 sshd 或 cloud-init，不要继续调试系统，换合格的 qcow2。
- 面板原有接口返回 `unauthorized`：这是宿主登录 Cookie 的网关，agent 应走 `/api/relay/agent/*` 入口，不要去改面板路由的鉴权档位。

## 截图索引

- `aliyun-setup-assets/00-原教程长图.webp`：原始长教程。
- `aliyun-setup-assets/01-续费页-5年168.jpg`：5 年 168 的续费价格页。
- `aliyun-setup-assets/02-新购页-自定义配置.webp`：新购页的完整参数与价格。
- `aliyun-setup-assets/03-控制台头像菜单.jpg` 到 `aliyun-setup-assets/15-授权完成.jpg`：控制台、RAM 子账号、权限、AccessKey 和终端配置逐步截图。
- `aliyun-setup-assets/16-我的订单-未支付.jpg`：控制台我的订单里的未支付 ECS 包年包月订单。
- `aliyun-setup-assets/17-订单详情-5年168.jpg`：订单详情，应付 168.00、5 年、1G ESSD PL0、成都可用区 B。

截图先按整张浏览器页面放上去即可，后续会替换成裁剪后的局部图并加箭头。网页里点图片要能放大，避免尺寸不统一时看不清按钮位置。
