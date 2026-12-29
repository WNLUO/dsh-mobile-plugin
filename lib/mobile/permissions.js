// 2026-12-30：需求变了：用户确认收掉只读档对扩展的限制，扩展安装 / 宿主动作 / 卡片回写 / 取数整包由 files.write 归到 view。
// 2026-12-26：/push/status 归 view —— 补上推送状态这条只读诊断路由的权限分类。
// 2026-12-20：设备提示动作归 manage（会让电脑侧做事），读归 view。
// 2026-12-18：中转配置只剩只读自查，手机侧没有改中转地址的写入口。
// 2026-12-08：无凭据记录不再按全权放行（auth 已统一 401）。
// 2026-12-06：两条朗读路由登记权限档——能力表只读归 view，合成会把文本送去电脑侧计费归 input。
// 2026-12-04：官方操作卡应答登记 approve——与答审批同档，宿主再按卡片种类判全局写权限。
// 2026-11-30：需求变为不接老权限缺省——库里有记录的凭据启动时补成显式权限，缺位不再当全权。
// 2026-11-29：/voice/lexicon/learn 归 input（会把用户内容写进电脑侧词库）。
// 2026-11-28：语音输入三条路由登记权限档——能力表归 view，整段 / 流式归 input。
// 升级权限优先使用本次已认证记录，身份轮换后不回查过期实例快照。
'use strict';

/**
 * 按设备发放的权限子集：权限位、档位、以及「移动路由 → 所需权限位」的分类表。
 *
 * 这是安全边界的**唯一真源**：路由守卫按这里判位，配对档位按这里展开，设备管理页按这里显示与
 * 降档；任何一处问「这条路由归哪一位」都改这里。
 *
 * 边界只收紧不放开：凭据记录没有 `permissions` 字段的，启动时已补成显式全权（隐式变显式，权限
 * 不变），运行时缺位按「没给」；没有记录的请求在鉴权层已被 401 `credential-unknown` 拦下。
 * `permissions: []` ≠ 缺失，是「明确什么都不给」，除 BASE 那几条保命接口外全部 403。授权只能
 * 收窄：手机只能在自己当前权限里往下减，授予 / 提权只在电脑侧。
 *
 * 一个权限位 gate 一组路由；依赖（input→view、dispatch→view、files.write→files.read）由档位保证
 * 闭包完整，运行时按位独立判定、不做隐式扩展。approve 不等于无副作用：能落地写动作，也能立自动放行。
 */

/** 十个权限位。只读类在前，方便肉眼对账。 */
const PERMISSIONS = Object.freeze({
  VIEW: 'view', // 看桌面快照、看会话内容与各种只读状态
  FILES_READ: 'files.read', // 读文件 / 目录 / 工作区 / git / 技能正文 / 画布只读
  INPUT: 'input', // 往会话注入输入、控制会话运行（发 / 停 / 改名 / 选模型 / 排队 / 已读）
  DISPATCH: 'dispatch', // 开新会话 / 派生分支 / 子代理 / 定时任务 / 取消后台任务
  APPROVE: 'approve', // 答审批、答提问 / 计划评审
  OPERATE: 'operate', // 让 AI 操作手机（动作通道 + 逐 App 访问 / 节奏设置 / 解绑）
  FILES_WRITE: 'files.write', // 写文件 / 目录 / 工作区 / git 写 / 技能写 / 画布写 / 收件箱清理
  TRANSFER: 'transfer', // 跨设备搬文件字节（上行分片 / 批量同步）
  MANAGE: 'manage', // 管权限本体：设备凭据（非自助）+ 中继控制（开关 / 配对码 / 吊销 / 重连）+ 网页登录令牌
  CONFIG: 'config', // 宿主配置面：模型 / 渠道 / 插件 / API 密钥 / 预设 / 播报开关
});

const ALL_PERMISSIONS = Object.freeze(Object.values(PERMISSIONS));

/** 三档：配对时在电脑侧选定，展开成 permissions 数组存进凭据。 */
const TIERS = Object.freeze({
  readonly: [PERMISSIONS.VIEW, PERMISSIONS.FILES_READ],
  approve: [PERMISSIONS.VIEW, PERMISSIONS.FILES_READ, PERMISSIONS.APPROVE],
  full: ALL_PERMISSIONS.slice(),
});

const TIER_NAMES = Object.freeze(Object.keys(TIERS));
const DEFAULT_TIER = 'full';

function isKnownTier(tier) {
  return typeof tier === 'string' && Object.prototype.hasOwnProperty.call(TIERS, tier);
}

/** 档位 → 权限数组（未知 / 缺省一律回全权，向后兼容）。 */
function permissionsForTier(tier) {
  return isKnownTier(tier) ? TIERS[tier].slice() : TIERS.full.slice();
}

/**
 * 依赖关系表本身：`input→view`、`dispatch→view`、`files.write→files.read` 这类。
 * 只作为**声明**留在这里（档位是照它手写的三档枚举），生产代码不调用它；唯一的调用方是
 * 测试，用来证实三档枚举确实自洽。
 */
const DEPENDENCIES = Object.freeze({
  [PERMISSIONS.INPUT]: [PERMISSIONS.VIEW],
  [PERMISSIONS.DISPATCH]: [PERMISSIONS.VIEW],
  [PERMISSIONS.APPROVE]: [PERMISSIONS.VIEW],
  [PERMISSIONS.OPERATE]: [PERMISSIONS.VIEW],
  [PERMISSIONS.FILES_WRITE]: [PERMISSIONS.FILES_READ],
  [PERMISSIONS.TRANSFER]: [PERMISSIONS.FILES_WRITE],
});

function missingDependencies(permissions) {
  const set = new Set(Array.isArray(permissions) ? permissions : []);
  const missing = new Set();
  for (const [perm, deps] of Object.entries(DEPENDENCIES)) {
    if (!set.has(perm)) continue;
    for (const dep of deps) if (!set.has(dep)) missing.add(dep);
  }
  return [...missing];
}

/** 把任意输入规范化成一组已知权限位（去重、丢掉不认识的）。返回 { permissions, unknown }。 */
function normalizePermissionsInput(input) {
  const list = Array.isArray(input) ? input : (input == null ? [] : [input]);
  const permissions = [];
  const unknown = [];
  for (const raw of list) {
    if (typeof raw !== 'string') { unknown.push(raw); continue; }
    const value = raw.trim();
    if (!ALL_PERMISSIONS.includes(value)) { unknown.push(raw); continue; }
    if (!permissions.includes(value)) permissions.push(value);
  }
  return { permissions, unknown };
}

/**
 * 「这条请求能不能做」。`permission` 为 null/空串（BASE 路由）也放行；没有记录按「没给」
 * 处理 —— 鉴权层已经把无记录的请求 401 掉了。有记录却缺 `permissions` 同样按「没给」
 * （这类老凭据启动时已补成显式权限）。
 */
function hasPermission(record, permission) {
  if (!permission) return true;
  if (!record || typeof record !== 'object') return false;
  const granted = record.permissions;
  // 需求变为不接老权限缺省：缺位不再隐式全权（老记录启动时已补成显式）。
  if (!Array.isArray(granted)) return false;
  return granted.includes(permission);
}

/**
 * 这台实例里还有没有「能答审批」的设备（approve 位）。
 *
 * 只读档设备收到的审批 / 提问卡点了必然 403（respond 两条路由归 approve）。审批桥与提问桥
 * 据此决定要不要建卡、推卡：一台能答的设备都没有时不推。`store` 是设备凭据库
 * （`credentialsEntry()`），由调用方传进来 —— 本文件不反向依赖凭据包。
 *
 * 口径与 `hasPermission` 一致：记录里缺 `permissions` 不算能答（启动时已补齐）；活动设备
 * 一台都没有时也返回 true —— 读不到清单的环境按全权处理，不能因为读不到就把提醒静默掐掉。
 */
function anyApprover(store) {
  try {
    if (!store || typeof store.listActive !== 'function' || typeof store.listDevices !== 'function') return true;
    const instanceIds = new Set();
    for (const row of store.listActive()) if (row && row.instanceId) instanceIds.add(row.instanceId);
    if (instanceIds.size === 0) return true;
    for (const instanceId of instanceIds) {
      for (const device of store.listDevices(instanceId)) {
        if (device && Array.isArray(device.permissions) && device.permissions.includes(PERMISSIONS.APPROVE)) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * 移动路由 → 所需权限位。`null` 表示 BASE（鉴权通过即放行，不查权限位）。
 * 值是字符串，或 `{ GET, POST, DELETE, ... }` 形状（同路径按方法分读写）。
 *
 * 分类原则：只读 → view / files.read；有副作用 → 对应写位。BASE 只放「连上 / 自愈 /
 * 自助解绑 / 升级」这几条 —— 收窄权限不能把一台设备变成永远连不上的砖。
 */
const BASE = Object.freeze([
  '/api/mobile/v1/status',
  '/api/mobile/v1/connection-info',
  '/api/mobile/v1/tunnel',
  '/api/mobile/v1/p2p/rendezvous',
  '/api/mobile/v1/device-credential/revoke',
  '/api/mobile/v1/device-credential/upgrade',
  // 换身份过渡期：用旧号下的凭据换当前号的新凭据，属于「自愈」，任何已鉴权设备都能调。
  '/api/mobile/v1/device-credential/sync-identity',
  // 手机自助降档：任何已鉴权设备都能把自己的权限往下收 —— 收窄动作本身不该被收窄挡住。
  '/api/mobile/v1/device-credential/permissions',
]);

const V = PERMISSIONS;
const MAP = Object.freeze({
  // ── view：只读观察 ──────────────────────────────────────────────
  '/api/mobile/v1/sessions': V.VIEW,
  '/api/mobile/v1/monitor': V.VIEW,
  // 推送链路只读现场：诊断入口只读内存与 outbox 快照，和 monitor 同一档。
  '/api/mobile/v1/push/status': V.VIEW,
  '/api/mobile/v1/session': V.VIEW,
  '/api/mobile/v1/session/messages': V.VIEW,
  // 历史 blob 的实例密钥（HK）：已配对设备的按需补发，纯只读。
  '/api/mobile/v1/history-key': V.VIEW,
  '/api/mobile/v1/session/step': V.VIEW,
  '/api/mobile/v1/session/changes': V.VIEW,
  '/api/mobile/v1/session/turn-steps': V.VIEW,
  // 整会话轮次导航：按游标分页读宿主的 turnOutline 投影，只读，和 turn-steps 同一档。
  '/api/mobile/v1/session/turn-outline': V.VIEW,
  // 停止后的「本轮交代」：只读这一轮的步骤流、只算展示结构，能力面同 session/step。
  '/api/mobile/v1/session/stop-summary': V.VIEW,
  // 运行时间线：一轮跑过的每一步，只读历史与直播副本现折，不新增任何能力面。
  '/api/mobile/v1/session/run-timeline': V.VIEW,
  // 回答下面的来源行：只从这一轮的工具步里取网址 / 路径 / 查询词，只给指针不带正文。
  '/api/mobile/v1/session/answer-sources': V.VIEW,
  '/api/mobile/v1/session/delivery': V.VIEW,
  '/api/mobile/v1/session/artifacts': V.VIEW,
  '/api/mobile/v1/session/archive': V.VIEW,
  '/api/mobile/v1/session/head': V.VIEW,
  // 子会话行：按父会话回它直接派出的子代理（只读体验，与整份清单同一档）。
  '/api/mobile/v1/session/children': V.VIEW,
  '/api/mobile/v1/session/models': V.VIEW,
  // 侧边提问入口：当前插件如实回 `side-question-unsupported`，不产生副作用，归 view。
  '/api/mobile/v1/session/side-question': V.VIEW,
  '/api/mobile/v1/session/stats': V.VIEW,
  '/api/mobile/v1/session/search': V.VIEW,
  '/api/mobile/v1/session/stream': V.VIEW,
  '/api/mobile/v1/events/stream': V.VIEW,
  '/api/mobile/v1/session-log': V.VIEW,
  '/api/mobile/v1/commands': V.VIEW,
  '/api/mobile/v1/subagents': V.VIEW,
  '/api/mobile/v1/stats/overview': V.VIEW,
  '/api/mobile/v1/agent-presets': V.VIEW,
  '/api/mobile/v1/agent-presets/read': V.VIEW,
  '/api/mobile/v1/schedule/catalog': V.VIEW,
  '/api/mobile/v1/schedule/list': V.VIEW,
  '/api/mobile/v1/schedule/history': V.VIEW,
  '/api/mobile/v1/schedule/view': V.VIEW,
  '/api/mobile/v1/inbox/status': V.VIEW,
  '/api/mobile/v1/inbox/clear': V.FILES_WRITE,
  '/api/mobile/v1/inbox/auto': V.CONFIG,
  '/api/mobile/v1/file-references': V.VIEW,
  '/api/mobile/v1/session-references': V.VIEW,
  '/api/mobile/v1/deepseek-account': V.VIEW,
  // 「这台电脑上还连着哪些手机」：只读清单，归 view。
  '/api/mobile/v1/paired-devices': V.VIEW,
  '/api/mobile/v1/model-meta': V.VIEW,
  '/api/mobile/v1/model-meta/apply': V.CONFIG,
  '/api/mobile/v1/llm/providers': V.VIEW,
  '/api/mobile/v1/llm/models': V.VIEW,
  '/api/mobile/v1/host-settings': { GET: V.VIEW, POST: V.CONFIG },
  '/api/mobile/v1/host-settings/mutate': V.CONFIG,
  '/api/mobile/v1/channels': V.VIEW,
  '/api/mobile/v1/channels/discover': V.CONFIG,
  '/api/mobile/v1/channels/save': V.CONFIG,
  '/api/mobile/v1/channels/delete': V.CONFIG,
  '/api/mobile/v1/plugins': V.VIEW,
  '/api/mobile/v1/skills': V.VIEW,
  '/api/mobile/v1/narration': { GET: V.VIEW, POST: V.FILES_WRITE },
  '/api/mobile/v1/extension/cards': V.VIEW,
  // 需求变了：用户确认收掉只读档对扩展的限制，卡片回写与扩展安装 / 动作不再要 files.write。
  '/api/mobile/v1/extension/card-state': V.VIEW,
  '/api/mobile/v1/extension/data': V.VIEW,
  '/api/mobile/v1/extension/catalog': V.VIEW,
  '/api/mobile/v1/extension/catalog/file': V.VIEW,
  '/api/mobile/v1/extension/catalog/archive': V.VIEW,
  '/api/mobile/v1/extension/dev/packages': V.VIEW,
  '/api/mobile/v1/extension/dev/file': V.VIEW,
  '/api/mobile/v1/extension/dev/archive': V.VIEW,
  '/api/mobile/v1/extension/action': V.VIEW,
  '/api/mobile/v1/pet/packs': V.VIEW,
  '/api/mobile/v1/pet/pack/file': V.VIEW,
  '/api/mobile/v1/pet/pack/delete': V.FILES_WRITE,
  // 中继配置：只读自查（diagnostics / probe / check-port 同理）。改配置只走电脑面板，
  // 手机这一侧没有写入口。
  '/api/mobile/v1/relay/config': { GET: V.VIEW },
  '/api/mobile/v1/relay/diagnostics': V.VIEW,
  '/api/mobile/v1/relay/probe': V.VIEW,
  '/api/mobile/v1/relay/check-port': V.VIEW,
  // 宿主下发的设备提示：读是只读；执行那颗按钮会让电脑侧做事（例如重启对方的桌面应用），
  // 与中继的重启 / 重连同档，只对全权设备开放。
  '/api/mobile/v1/host-notice': V.VIEW,
  '/api/mobile/v1/host-notice/action': V.MANAGE,
  // 插件市场只读浏览
  '/api/mobile/v1/plugin/market': V.VIEW,
  '/api/mobile/v1/plugin/market/registries': V.VIEW,
  '/api/mobile/v1/plugin/market/detail': V.VIEW,
  '/api/mobile/v1/plugin/market/inspect': V.VIEW,
  '/api/mobile/v1/plugin/market/progress': V.VIEW,
  '/api/mobile/v1/plugin/market/versions': V.VIEW,
  '/api/mobile/v1/plugin/update/status': V.VIEW,
  '/api/mobile/v1/plugin/update/check': V.VIEW,
  '/api/mobile/v1/plugin/self': V.VIEW,

  // ── files.read：读文件 / 目录 / 工作区 / git / 技能正文 ─────────
  '/api/mobile/v1/file/read': V.FILES_READ,
  '/api/mobile/v1/file/stat': V.FILES_READ,
  '/api/mobile/v1/directory/list': V.FILES_READ,
  '/api/mobile/v1/directory/roots': V.FILES_READ,
  '/api/mobile/v1/directory/listing': V.FILES_READ,
  '/api/mobile/v1/workspaces': V.FILES_READ,
  '/api/mobile/v1/git/repo': V.FILES_READ,
  '/api/mobile/v1/git/status': V.FILES_READ,
  '/api/mobile/v1/git/diff': V.FILES_READ,
  '/api/mobile/v1/git/log': V.FILES_READ,
  '/api/mobile/v1/git/show': V.FILES_READ,
  '/api/mobile/v1/git/branches': V.FILES_READ,
  '/api/mobile/v1/git/overview': V.FILES_READ,
  // GitHub PR 那一层：只读列表 / 检查 / 评论归读；标 ready 与合并会真的动远端仓库，归 git 写。
  '/api/mobile/v1/git/prs': { GET: V.FILES_READ, POST: V.FILES_WRITE },
  '/api/mobile/v1/git/pr/checks': V.FILES_READ,
  '/api/mobile/v1/git/pr/comments': { GET: V.FILES_READ, POST: V.FILES_WRITE },
  '/api/mobile/v1/git/pr/ready': V.FILES_WRITE,
  '/api/mobile/v1/git/pr/merge': V.FILES_WRITE,
  // Forge 评审：读链归 files.read；写评审 / 检查重跑 / 请求评审 / 更新分支 / 合并都动远端仓库，归 files.write。
  '/api/mobile/v1/git/forge/capabilities': V.VIEW,
  '/api/mobile/v1/git/forge/state': V.FILES_READ,
  '/api/mobile/v1/git/forge/diff': V.FILES_READ,
  '/api/mobile/v1/git/forge/checks': V.FILES_READ,
  '/api/mobile/v1/git/forge/commits': V.FILES_READ,
  '/api/mobile/v1/git/forge/review': V.FILES_READ,
  '/api/mobile/v1/git/forge/reviewers': V.FILES_READ,
  '/api/mobile/v1/git/forge/viewed': { GET: V.FILES_READ, POST: V.FILES_WRITE },
  '/api/mobile/v1/git/forge/track': V.FILES_WRITE,
  '/api/mobile/v1/git/forge/dismiss': V.FILES_WRITE,
  '/api/mobile/v1/git/forge/review-write': V.FILES_WRITE,
  '/api/mobile/v1/git/forge/submit-review': V.FILES_WRITE,
  '/api/mobile/v1/git/forge/rerun-checks': V.FILES_WRITE,
  '/api/mobile/v1/git/forge/request-reviews': V.FILES_WRITE,
  '/api/mobile/v1/git/forge/update-branch': V.FILES_WRITE,
  '/api/mobile/v1/git/forge/ready': V.FILES_WRITE,
  '/api/mobile/v1/git/forge/merge': V.FILES_WRITE,
  // 官方工作树：状态读；清理会触发宿主删归档工作树目录，归 files.write（见下方）；
  // 请求与恢复动会话工作目录，归 dispatch（宿主再按 Session sandbox 复核）。
  '/api/mobile/v1/git/worktree/state': V.FILES_READ,
  '/api/mobile/v1/session/file': V.FILES_READ,
  '/api/mobile/v1/session/attachment': V.FILES_READ,
  '/api/mobile/v1/session/local-image': V.FILES_READ,
  '/api/mobile/v1/skill/list': V.FILES_READ,
  '/api/mobile/v1/skill/content': V.FILES_READ,
  '/api/mobile/v1/skill/trash': { GET: V.FILES_READ, POST: V.FILES_READ },

  // ── input：会话输入 / 控制 ─────────────────────────────────────
  '/api/mobile/v1/session/send': V.INPUT,
  '/api/mobile/v1/session/stop': V.INPUT,
  '/api/mobile/v1/session/rename': V.INPUT,
  '/api/mobile/v1/session/read': V.INPUT,
  '/api/mobile/v1/session/select-model': V.INPUT,
  '/api/mobile/v1/session/model-option': V.INPUT,
  // 会话级「启用智能体团队协作」：写的是这条会话自己的日志（宿主 agentTeams.setEnabled），
  // 与会话控制同一档；视图档只看得到开关状态、点不动它。
  '/api/mobile/v1/session/team-mode': V.INPUT,
  '/api/mobile/v1/session/goal': V.INPUT,
  '/api/mobile/v1/session/queue/update': V.INPUT,

  // ── dispatch：派任务 / 开新会话 / 定时 / 取消后台 ──────────────
  '/api/mobile/v1/session/new': V.DISPATCH,
  '/api/mobile/v1/session/fork': V.DISPATCH,
  '/api/mobile/v1/subagents/prompt': V.DISPATCH,
  '/api/mobile/v1/subagents/interrupt': V.DISPATCH,
  '/api/mobile/v1/schedule/create': V.DISPATCH,
  '/api/mobile/v1/schedule/update': V.DISPATCH,
  '/api/mobile/v1/schedule/delete': V.DISPATCH,
  '/api/mobile/v1/schedule/pause': V.DISPATCH,
  '/api/mobile/v1/schedule/resume': V.DISPATCH,
  '/api/mobile/v1/schedule/run': V.DISPATCH,
  '/api/mobile/v1/jobs/cancel': V.DISPATCH,
  '/api/mobile/v1/jobs/start': V.DISPATCH, // 恒 501，仍登记以保分类完整
  // 官方工作树的请求 / 取消 / 停止 / 重试 / 恢复 / 在项目目录继续：动会话工作目录与生命周期。
  '/api/mobile/v1/git/worktree/request': V.DISPATCH,
  '/api/mobile/v1/git/worktree/cancel': V.DISPATCH,
  '/api/mobile/v1/git/worktree/stop': V.DISPATCH,
  '/api/mobile/v1/git/worktree/retry': V.DISPATCH,
  '/api/mobile/v1/git/worktree/restore': V.DISPATCH,
  '/api/mobile/v1/git/worktree/continue': V.DISPATCH,

  // ── approve：答审批 / 答提问 ───────────────────────────────────
  '/api/mobile/v1/approval/respond': V.APPROVE,
  '/api/mobile/v1/question/respond': V.APPROVE,
  // 官方操作卡应答（启用插件 / 创建页面等）：与答审批同一档——它是对一条提案的取舍，
  // 真正的写动作仍由宿主按卡片种类的 global / writes 策略判定，不在这里另开权限面。
  '/api/mobile/v1/action-card/act': V.APPROVE,
  // 审批自动放行规则（读规则 / 撤销某条规则）：读归 view，改归 approve ——「这台设备能不能
  // 自己定自动放行」属于审批权限本身，不是普通配置。
  '/api/mobile/v1/approval/rules': { GET: V.VIEW, POST: V.APPROVE },
  '/api/mobile/v1/approval/rules/revoke': V.APPROVE,

  // ── 预览：WebSocket 升级路由 ─────────────────────────────────
  // 它不经过 `guarded`（升级请求要的是一次拒绝或一次握手，不是 JSON 信封），校验写在
  // relay/preview.js 的 `handleUpgrade` 里，用的仍是这张表。登记在这里，是为了让
  // 「每条注册的路由都被权限表覆盖」那条守卫能看见它。
  // 内置浏览器预览：手机点一个 localhost 链接、把这台电脑上的某个本地端口接进内置浏览器。
  // 它是**看**（用户点开一页），归 view：三档里只读与可答审批都带 view，行为不变；真正被
  // 这条关掉的是 `permissions: []` 那种「明确什么都不给」的设备 —— 它们原来也能连上来。
  // 它能拨到哪儿另有独立的边界（protectedPorts / webapp 那一档，见 relay/preview.js）。
  '/api/mobile/v1/preview': V.VIEW,
  // 对话页长连接（WebSocket 升级路由）：与 preview 同档，归只读；逐路由权限仍由 mux 转发的
  // 本地回环 HTTP 自己判（mux 只是搬运，不另立权限面）。
  '/api/mobile/v1/mux': V.VIEW,
  // 语音输入（docs/voice-input-contract.md）：看能力表归只读；整段与流式都会把音频送去识别、
  // 花电脑侧额度并改变会话输入，属于用户输入，归 input（与 session/send 同档）。
  // 流式是 WebSocket 升级路由，权限判定写在 mobile/voice/stream.js 的握手前，用的就是这张表。
  '/api/mobile/v1/voice/capabilities': V.VIEW,
  '/api/mobile/v1/voice/transcribe': V.INPUT,
  // 语音消息（2026-12-11，契约 §8）：与整段识别同一档 —— 音频送去识别、花电脑侧额度、并改变
  // 会话输入（其中「落盘 + 跟着会话删」那部分在 voice/note.js，与权限无关）。
  '/api/mobile/v1/voice/note': V.INPUT,
  '/api/mobile/v1/voice/stream': V.INPUT,
  // 朗读：能力表只读；合成把文本送去宿主 TTS（按字计费、出网）归 input，与整段识别同档。
  '/api/mobile/v1/voice/speak-capabilities': V.VIEW,
  '/api/mobile/v1/voice/speak': V.INPUT,
  // 学习词库：会把用户内容整理后写电脑侧词库，属用户输入，归 input。
  '/api/mobile/v1/voice/lexicon/learn': V.INPUT,

  // ── files.write：写文件 / 工作区 / git 写 / 技能写 / 画布写 ─────
  '/api/mobile/v1/file/create': V.FILES_WRITE,
  '/api/mobile/v1/file/delete': V.FILES_WRITE,
  '/api/mobile/v1/file/rename': V.FILES_WRITE,
  '/api/mobile/v1/directory/create': V.FILES_WRITE,
  // 把这一轮回答落成文件：带正文写盘，落点与 file/create 同一份允许区，归 files.write。
  '/api/mobile/v1/session/write-body': V.FILES_WRITE,
  // 项目写入队列的暂停 / 恢复：POST 能暂停任意项目的写队列、卡住别人的写入，归 files.write；
  // GET 只读开关状态，仍是 view。
  '/api/mobile/v1/project/writes': { GET: V.VIEW, POST: V.FILES_WRITE },
  '/api/mobile/v1/workspace/create': V.FILES_WRITE,
  '/api/mobile/v1/workspace/add-directory': V.FILES_WRITE,
  '/api/mobile/v1/workspace/delete': V.FILES_WRITE,
  '/api/mobile/v1/workspace/move': V.FILES_WRITE,
  '/api/mobile/v1/workspace/move-session': V.FILES_WRITE,
  '/api/mobile/v1/workspace/rename': V.FILES_WRITE,
  '/api/mobile/v1/workspace/archive-session': V.FILES_WRITE,
  '/api/mobile/v1/workspace/unarchive-session': V.FILES_WRITE,
  '/api/mobile/v1/workspace/pin-session': V.FILES_WRITE,
  '/api/mobile/v1/workspace/unpin-session': V.FILES_WRITE,
  '/api/mobile/v1/workspace/clear-archived': V.FILES_WRITE,
  '/api/mobile/v1/git/stage': V.FILES_WRITE,
  '/api/mobile/v1/git/unstage': V.FILES_WRITE,
  '/api/mobile/v1/git/commit': V.FILES_WRITE,
  '/api/mobile/v1/git/checkout': V.FILES_WRITE,
  '/api/mobile/v1/git/push': V.FILES_WRITE,
  // 清理归档工作树会触发宿主删目录，与 git 写同档；路由只接 POST，GET 预取不触发。
  '/api/mobile/v1/git/worktree/cleanup': V.FILES_WRITE,
  '/api/mobile/v1/skill/create': V.FILES_WRITE,
  '/api/mobile/v1/skill/save': V.FILES_WRITE,
  '/api/mobile/v1/skill/delete': V.FILES_WRITE,
  '/api/mobile/v1/skill/trash/restore': V.FILES_WRITE,

  // ── transfer：传文件 ──────────────────────────────────────────
  '/api/mobile/v1/upload/begin': V.TRANSFER,
  '/api/mobile/v1/upload/chunk': V.TRANSFER,
  '/api/mobile/v1/upload/finish': V.TRANSFER,
  '/api/mobile/v1/upload/abort': V.TRANSFER,
  '/api/mobile/v1/sync/tickets': V.TRANSFER,
  '/api/mobile/v1/sync/ack': V.TRANSFER,

  // ── manage：设备凭据本体 + 中继控制 + 网页登录令牌 ─────────────
  // 吊销一台已配对手机：动的是凭据本体，与设备凭据同档（manage）。
  '/api/mobile/v1/paired-devices/revoke': V.MANAGE,
  '/api/mobile/v1/relay/enabled': V.MANAGE,
  '/api/mobile/v1/relay/pairing-code': V.MANAGE,
  '/api/mobile/v1/relay/revoke-all': V.MANAGE,
  '/api/mobile/v1/relay/reconnect': V.MANAGE,
  '/api/mobile/v1/relay/restart-sidecar': V.MANAGE,
  '/api/mobile/v1/host-web': V.MANAGE,
  // APP 网络页的实验性反向连接开关：与中继控制同档（manage），handler 内再核属主设备。
  '/api/mobile/v1/reverse-tailcat/enabled': V.MANAGE,

  // ── config：宿主配置面（模型 / 渠道 / 插件 / 密钥 / 预设）─────────
  '/api/mobile/v1/credentials/set': V.CONFIG,
  '/api/mobile/v1/credentials/unset': V.CONFIG,
  '/api/mobile/v1/credentials': { GET: V.VIEW, POST: V.CONFIG },
  '/api/mobile/v1/plugin/self/auto': V.CONFIG,
  // 「DSH 插件市场」的清单：只读一份社区公开 JSON、只算 installSpec，不装不卸、不写盘，
  // 所以归读。装的动作仍走下面那几条 market 路由（CONFIG）。
  '/api/mobile/v1/plugin/catalog': V.VIEW,
  '/api/mobile/v1/plugin/market/install': V.CONFIG,
  '/api/mobile/v1/plugin/market/remove': V.CONFIG,
  '/api/mobile/v1/plugin/market/update': V.CONFIG,
  '/api/mobile/v1/plugin/market/cancel': V.CONFIG,
  '/api/mobile/v1/plugin/market/enabled': V.CONFIG,
  '/api/mobile/v1/plugin/update/apply': V.CONFIG,
  '/api/mobile/v1/plugin/update/defer': V.CONFIG,
  '/api/mobile/v1/agent-presets/copy': V.CONFIG,
  '/api/mobile/v1/agent-presets/remove': V.CONFIG,
  '/api/mobile/v1/agent-presets/default': V.CONFIG,
  '/api/mobile/v1/magpie/web': V.CONFIG,

  // ── 学习画像与开关（契约 B 块）：读画像 / 读开关归 view；刷新画像、写开关与归纳归 config。
  // study 会花电脑侧渠道的额度，按「花额度的 config」一档，不放给只读设备。
  '/api/mobile/v1/device-profile': V.VIEW,
  '/api/mobile/v1/device-profile/refresh': V.CONFIG,
  '/api/mobile/v1/device-profile/study': V.CONFIG,
  // AI 写提交信息：只读 diff 却会调宿主模型烧额度，与画像归纳同档，不放给只读设备。
  '/api/mobile/v1/git/commit-message': V.CONFIG,
  // 同路径按方法分读写：GET 看当前开关、POST 写开关（宿主注册器不分方法）。
  '/api/mobile/v1/learning-switches': { GET: V.VIEW, POST: V.CONFIG },
  // ── 一键网络：状态、余额、流量、权限检查与预取状态都是读，归 view。
  // 授权、开始预取与登录采集会改本机状态（写凭证 / 下载工具 / 追加日志），归 config。
  '/api/mobile/v1/network-setup': V.VIEW,
  '/api/mobile/v1/network-account': V.VIEW,
  '/api/mobile/v1/network-traffic': V.VIEW,
  '/api/mobile/v1/network-oauth': { GET: V.VIEW, POST: V.CONFIG },
  '/api/mobile/v1/network-permissions': V.VIEW,
  '/api/mobile/v1/network-regions': V.VIEW,
  '/api/mobile/v1/network-plan': V.CONFIG,
  '/api/mobile/v1/network-progress': V.CONFIG,
  '/api/mobile/v1/network-launch': V.CONFIG,
  '/api/mobile/v1/network-prepare': { GET: V.VIEW, POST: V.CONFIG },
  '/api/mobile/v1/network-login-trace': V.CONFIG,
});

const BASE_SET = new Set(BASE);

/**
 * 去掉查询串与末尾斜杠、并剥掉部署前缀，得到用于查表的 pathname。
 *
 * 锚到 `/api/mobile/v1/` 这一段的理由：守卫拿到的是原始 `req.url`，而请求签名用的是从这段
 * 起算的剥前缀路径（见 `shared/e2ee-request.js` 的 `signedPath`）。两处用两套口径时，部署
 * 带前缀（`/deploy/api/mobile/v1/...`）会让所有路由都对不上表、被判成未分类而 403。
 * 找不到这段就按原样返回，与 `signedPath` 一致。
 */
function pathnameOf(path) {
  if (typeof path !== 'string' || !path) return '';
  const q = path.indexOf('?');
  let p = q >= 0 ? path.slice(0, q) : path;
  const h = p.indexOf('#');
  if (h >= 0) p = p.slice(0, h);
  const base = '/api/mobile/v1/';
  const hit = p.indexOf(base);
  if (hit >= 0) p = p.slice(hit);
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/**
 * 解析一条移动路由所需的权限位。
 * 返回 `null`（BASE，不查权限）/ 权限位字符串 / `'unknown'`（没分类，调用方应 fail-closed）。
 */
function resolvePermission(path, method = 'GET') {
  const name = pathnameOf(path);
  if (BASE_SET.has(name)) return null;
  const entry = MAP[name];
  if (entry === undefined) return 'unknown';
  if (typeof entry === 'string') return entry;
  const verb = String(method || 'GET').toUpperCase();
  if (entry[verb] !== undefined) return entry[verb];
  // 同路径不同方法没单独列的兜底：GET 归读、其余按写（宁可严）。
  if (entry.GET !== undefined && verb === 'GET') return entry.GET;
  return entry.POST !== undefined ? entry.POST : (entry.GET !== undefined ? entry.GET : 'unknown');
}

/**
 * 预览这条 WebSocket 升级路由用的权限判定三件套。
 *
 * 这两条是 WebSocket 升级，不过 `guarded`（升级请求要的是一次拒绝或一次握手，不是 JSON
 * 信封），但「谁都能连」不是选项。所以把 `guarded` 里同一套判定（同一个 `resolve` /
 * `has`）单独包一份给它们的服务用；`recordOf` 按请求出示的凭据取记录，与 guarded 里挂
 * `req.__dshRecord` 是同一个查法。装配层只传四个已存在的东西，判断逻辑不生第二份。
 *
 * @param {{ credentials: object, instanceId: string, presentedCredential: (req) => string|null }} deps
 */
function createUpgradePermission({ credentials, instanceId, presentedCredential } = {}) {
  return {
    resolve: resolvePermission,
    has: hasPermission,
    recordOf: (req) => {
      if (req && req.__dshRecord && typeof req.__dshRecord === 'object') return req.__dshRecord;
      if (!credentials || typeof credentials.lookup !== 'function') return null;
      let presented = null;
      try { presented = presentedCredential ? presentedCredential(req) : null; } catch { presented = null; }
      return presented ? credentials.lookup(presented, instanceId) : null;
    },
  };
}

/** 该 path 是否已被分类（BASE 或 MAP）。测试用来钉「没有漏网路由」。 */
function isClassified(path) {
  const name = pathnameOf(path);
  return BASE_SET.has(name) || MAP[name] !== undefined;
}

module.exports = {
  PERMISSIONS,
  ALL_PERMISSIONS,
  TIERS,
  TIER_NAMES,
  DEFAULT_TIER,
  DEPENDENCIES,
  isKnownTier,
  permissionsForTier,
  missingDependencies,
  normalizePermissionsInput,
  hasPermission,
  anyApprover,
  resolvePermission,
  createUpgradePermission,
  isClassified,
  pathnameOf,
};
