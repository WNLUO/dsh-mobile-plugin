// 取消归档的重投不能沿用另一 Agent 的回执，也不能修改切换后的同号会话。
// 项目清单降级时保留原快照，归档写入后即刻作废旧投影并按 Agent 记回执。
// 归档写入回执携带实际应答的 Agent 和会话 ID，供手机逐项核对。
// 浏览、创建和工作区登记透传真实路径，保留目录名称末尾的空格。
'use strict';

/**
 * dsh-mobile 工作区/目录浏览：透传宿主 apiProxy 的目录浏览与工作区采纳 RPC。
 *
 * 移动端是远程遥控器，不能像桌面端那样弹被控端的原生目录对话框。
 *
 * directory-picker-auto 只在「web 服务绑到非回环」或「平台不是 darwin/win32」时挂 browse，
 * 桌面 profile 宿主两者都不满足、恒解析成 native。所以宿主不服务 browse 时，两个目录动词由
 * 插件自带实现兜底（见 lib/mobile/directory-browse.js）；本模块只做与 sessions.js 相同的
 * 透传包装。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');
const { isFreshRequest } = require('../shared/fresh-request');
const { stableRevision, unchangedListBody } = require('../shared/list-revision.js');
const { listSignal: sharedListSignal } = require('../shared/list-signal.js');
// 条件刷新要记的那几样按 ctx 隔离：这类模块级状态只许住在 session-cache.js。
const { workspaceShortcutStateOf, environmentUpdateQueueOf } = require('./session-cache.js');
// 会话列表缓存归 sessions.js 管。归档/移动会话会改变列表行本身，必须让那边立刻失效，
// 否则手机端按完「归档会话」，那一行最长 10 秒还留在侧栏里，看着像没归档。
const { invalidateSessionList } = require('./sessions.js');
const { withIdempotency, requestIdOf } = require('./idempotency.js');
const { canonicalDeviceKey } = require('./session-cache.js');
const { archiveWriteGuard, noteDesktopArchive } = require('./desktop-archive.js');
const { incompleteHostList } = require('./session-flags.js');
const { sessionListSource } = require('./agent-identity.js');
const { unwrap } = require('./envelope.js');
const { describeProjectGit } = require('./git-repos.js');
const { listRoots } = require('./drive-roots.js');
const { withWorkspaceDirectories, workspacePathsOf } = require('./workspace-directories.cjs');
const { allowedRoots, inAllowedZone } = require('./allowed-zone.js');
const nodePath = require('node:path');

/** 调宿主 apiProxy.host.*（directory-picker 的 browse 能力）。 */
function callHost(ctx, method, payload) {
  return ctx.apiProxy.host[method]({ rpcId: 'mobile', method: `host.${method}`, payload });
}

/** 调宿主 apiProxy.workspace.*（工作区清单与采纳）。 */
function callWorkspace(ctx, method, payload) {
  return ctx.apiProxy.workspace[method]({ rpcId: 'mobile', method: `workspace.${method}`, payload });
}

/**
 * GET /api/mobile/v1/workspaces（token）
 * 列出被控端当前所有工作区，供侧边栏「工作区」区块渲染与重命名/删除判定。
 */
/**
 * 给每条工作区挂上 Git 仓库标记（`git`）。
 *
 * 多目录工作区依次看它的每个目录，取第一个命中仓库的；都不是仓库时按主目录给「不是仓库」
 * 的结论。没有路径的条目连目录都没有，不给结论，免得把「我不知道」说成「我查过了」。
 * 识别本身不抛错、按目录缓存，所以这里不再包 try —— 包了只会把真 bug 藏起来。
 */
async function attachGitMarkers(items, options) {
  return Promise.all(items.map(async (item) => {
    if (!item || typeof item !== 'object') return item;
    const paths = workspacePathsOf(item);
    if (!paths.length) return item;
    let marker = await describeProjectGit(paths[0], options);
    for (const dir of paths.slice(1)) {
      if (marker.isRepo) break;
      const found = await describeProjectGit(dir, options);
      if (found.isRepo) marker = found;
    }
    // 手机上只用到「是不是仓库」「仓库根在哪」（侧栏入口的可见性与跳转参数），分支
    // 留在里面是因为它参与 revision、换分支确实该让镜像更新。**并列仓库清单不下发**：
    // 一份最多二十条、每条带着仓库/子模块/worktree 的路径与身份，而 Git 页是自己现查的，
    // 这份数组在列表响应里纯属白占字节。
    return {
      ...item,
      git: { isRepo: marker.isRepo, root: marker.root, branch: marker.branch },
    };
  }));
}

/** 兼容缺少完整读取标记的旧桌面，本机登记与实际项目根能相互对照时才确认。 */
async function legacyProjectsMatch(ctx, items) {
  const get = name => typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
  if (!get('desktopWorkspaceRegistry')) return true;
  const agent = sessionListSource(ctx);
  if (!agent) return false;
  const acp = get('acpClient');
  if (acp?.connected === false) return false;
  if (!acp?.can?.('project/list')) return true; // 这类 Agent 的本地登记就是工作区来源。
  // 旧代理会吞掉同步错误，也会把坏项目页折成空。非空项目可逐根对照，裸空不能清旧登记。
  if (!items.length || typeof acp.listProjects !== 'function') return false;
  try {
    const projects = await acp.listProjects();
    if (sessionListSource(ctx) !== agent || !Array.isArray(projects) || projects.length !== items.length) return false;
    return projects.every((project, index) => {
      const row = items[index];
      const roots = new Set(workspacePathsOf(row));
      const name = typeof project?.name === 'string' ? project.name.trim() : '';
      return Boolean(project?.id && roots.size && (!name || row.title === name) && Array.isArray(project.paths)
        && roots.size === project.paths.length && new Set(project.paths).size === roots.size
        && project.paths.every(dir => roots.has(dir)));
    });
  } catch { return false; }
}

/** 工作区快照供手机与镜像共用，归档编号只参与 revision，fresh 跳过仓库识别缓存。 */
async function buildWorkspacesBody(ctx, options = {}) {
  const agent = sessionListSource(ctx);
  const { value, error } = unwrap(await callWorkspace(ctx, 'list', {}));
  if (error) return { ok: false, error };
  // 宿主报「成功」却没有给出清单数组，这是**没取到**，不是「你没有工作区」。
  // 旧实现兜底成 `{ ok:true, items:[] }`，于是空篮子一路通过 workspace-guard（只判 .ok）、
  // 被中转冻结成权威空清单、App 下一次 15s 轮询把好数据整个覆盖掉且全程零报错——
  // 真机表现就是侧边栏只剩一根设备行、点不开、只有下拉刷新能救。
  // 形状不对必须走错误通道：下游（App 保留旧数据、镜像保持上一份好快照）才能正确反应。
  const normalized = withWorkspaceDirectories(value);
  const items = Array.isArray(normalized) ? normalized : (normalized && Array.isArray(normalized.items) ? normalized.items : null);
  if (items === null || incompleteHostList(value) || (value.complete !== true && !(await legacyProjectsMatch(ctx, items)))) {
    return {
      ok: false,
      error: {
        code: 'host-workspace-list-degraded',
        message: '暂时无法读取完整的宿主工作区清单',
      },
    };
  }
  const archivedSessionIds = value && Array.isArray(value.archivedSessionIds)
    ? value.archivedSessionIds.filter(id => typeof id === 'string')
    : [];
  const marked = await attachGitMarkers(items, { fresh: Boolean(options.fresh) });
  if (agent !== sessionListSource(ctx)) return { ok: false, error: { code: 'host-workspace-list-degraded', message: '读取工作区期间 Agent 已切换' } };
  return {
    ok: true,
    items: marked,
    // 与 sessions 快照同款的新鲜度/空态契约（见 lib/mobile/sessions.js 的说明）：
    // App 把 generatedAt + revision 存进快照用于展示「数据时间」，emptyConfirmed
    // 让「用户真的删光了工作区」不必再靠连续两次空去猜。
    generatedAt: Date.now(),
    // 归档集合也算进 revision：仅它变化时也必须让镜像推送判为新版本。
    // 仓库标记只保留下发的那三格；并列仓库清单不进 revision、也不再随清单下发。
    revision: stableRevision({ items: marked, archivedSessionIds }),
    emptyConfirmed: marked.length === 0,
  };
}

/** 短路状态的最长信任时间：只是兜底，工作区信号一涨就会被判失效。 */
const WORKSPACE_SHORTCUT_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * GET /api/mobile/v1/workspaces?rev=<上次的 revision>（token）
 *
 * 与 `/sessions` 同一条条件刷新契约（形状见 `lib/shared/list-revision.js` 的
 * `unchangedListBody`）：`rev` 与最终 body 的 revision **恰好相等**时只回一句
 * `{ok, unchanged:true, revision, generatedAt}`，不带 items。这条路由没有响应缓存，
 * 所以只判「这份刚构建出来的 body」。
 * `?fresh=1` 是写后刷新，必须拿到真数据，一律不走这条。
 */
async function handleWorkspaces(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const rev = (url.searchParams.get('rev') || '').trim();
  const fresh = isFreshRequest(req.url);
  // 仓库识别也认这一个 `fresh`：写后刷新 / 下拉刷新必须看见刚新建的仓库，
  // 不能被识别那 15 秒的目录缓存挡回去。
  //
  // 构建前短路：这份响应里有 `archivedSessionIds`（一份几十 KB 的数组），每 15 秒重建
  // 一次纯属白费。与 `/sessions` 同一条判据：客户端 rev 命中的那份没变、工作区信号没涨、
  // 而且真有观众（推送调度器在跑，信号才可信）。
  const cache = workspaceShortcutStateOf(ctx);
  // 构建前采样信号：期间若 pusher 抬了新信号，旧 body 的 revision 不能记到新信号上，
  // 否则带旧 rev 的请求会连续命中短路缓存，最长 5 分钟看不到桌面刚改的工作区。
  const signalRevision = sharedListSignal.watching() ? sharedListSignal.workspaceSnapshot().revision : '';
  if (!fresh && rev && sharedListSignal.watching()) {
    const current = sharedListSignal.workspaceSnapshot().revision;
    if (cache.lastRevision === rev && cache.lastSignalRevision === current
      && Date.now() - cache.lastBuiltAt <= WORKSPACE_SHORTCUT_MAX_AGE_MS) {
      return sendJson(res, 200, { ok: true, unchanged: true, revision: rev, generatedAt: cache.lastGeneratedAt });
    }
  }
  const body = await buildWorkspacesBody(ctx, { fresh });
  if (body.error?.code === 'host-workspace-list-degraded') return sendJson(res, 500, body);
  if (body && typeof body.revision === 'string' && body.revision) {
    cache.lastRevision = body.revision;
    cache.lastGeneratedAt = body.generatedAt;
    cache.lastSignalRevision = signalRevision;
    cache.lastBuiltAt = Date.now();
  }
  const unchanged = fresh ? null : unchangedListBody(body, rev);
  sendJson(res, 200, unchanged || body);
}

/**
 * GET /api/mobile/v1/directory/list?path=…（token；path 缺省 = 被控端主目录）
 * 透传宿主 host.listDirectory：返回 { path, home, crumbs, entries, truncated }，
 * 供前端目录浏览器渲染面包屑与文件夹行（Show hidden 开关在前端侧边过滤）。
 */
async function handleListDirectory(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const path = url.searchParams.get('path');
  const payload = path && path.trim() ? { path } : {};
  const { value, error } = unwrap(await callHost(ctx, 'listDirectory', payload));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, listing: value });
}

/**
 * GET /api/mobile/v1/directory/roots（token）
 * 「添加工作区」的盘符层：宿主 browse 后端只列某一层目录的内容、从不枚举盘符/挂载卷，而手机端
 * 的目录浏览器一打开就落在被控端主目录 —— Windows 上它永远在 C 盘、Mac 上永远在主目录，别的盘
 * 没有任何入口。Windows 回真实存在的盘符，macOS 回根 + `/Volumes` 下的挂载卷，其余平台回文件
 * 系统根；只有一项时 App 不显示这一层。
 *
 * 不走宿主：host.listDirectory 只认路径、给不出一份根清单，而枚举本身与目录选择器的部署
 * 形态无关（browse / native 两种宿主下答案一样）。
 */
async function handleDirectoryRoots(_ctx, _req, res) {
  sendJson(res, 200, { ok: true, roots: await listRoots() });
}

/**
 * POST /api/mobile/v1/directory/create（token）{ path, name }
 * 透传宿主 host.createDirectory：在被控端 `path` 下新建名为 `name` 的文件夹。
 * name 必须为单个非空路径段（不允许含 / 或 \\）。
 */
async function handleCreateDirectory(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const path = body && typeof body.path === 'string' ? body.path : '';
  const name = body && typeof body.name === 'string' ? body.name : '';
  if (!path.trim() || !name.trim()) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 path 或 name' } });
  const { value, error } = unwrap(await callHost(ctx, 'createDirectory', { path, name }));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, path: value && value.path });
}

/**
 * POST /api/mobile/v1/workspace/create（token）{ path }
 * 透传宿主 workspace.create：把被控端 `path` 目录采纳为一个工作区（已存在则返回现有项）。
 * 返回 { workspace: { workspaceId, path, title, ... }, created }。
 */
async function handleCreateWorkspace(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const path = body && typeof body.path === 'string' ? body.path : '';
  if (!path.trim()) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 path' } });
  const { value, error } = unwrap(await callWorkspace(ctx, 'create', { path }));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, workspace: value && value.workspace, created: !!(value && value.created) });
}

/**
 * POST /api/mobile/v1/workspace/add-directory（token）{ workspaceId, path }
 * 0.4 多目录工作区：把一个目录并进已有工作区的默认环境，主目录始终排第一项。
 * 目录必须落在与文件读写同一份允许区里；老宿主没有环境接口时明确报不支持。
 */
/** 环境更新是整份资源覆盖：同一工作区的并发加入必须串行，锁内重新读清单再写。 */
function serializeEnvironmentUpdate(ctx, workspaceId, task) {
  const byWorkspace = environmentUpdateQueueOf(ctx, workspaceId);
  const prev = byWorkspace.get(workspaceId) || Promise.resolve();
  const next = prev.then(task, task);
  // 失败也要把队列交下去，不能让一次失败卡住后续加入。
  byWorkspace.set(workspaceId, next.catch(() => {}));
  return next;
}

async function handleAddWorkspaceDirectory(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const workspaceId = body && typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
  const raw = body && typeof body.path === 'string' ? body.path : '';
  if (!workspaceId || !raw.trim() || !nodePath.isAbsolute(raw)) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 workspaceId 和绝对路径 path' } });
  }
  try {
    const result = await serializeEnvironmentUpdate(ctx, workspaceId, async () => {
      const listed = unwrap(await callWorkspace(ctx, 'list', {}));
      if (listed.error) return { status: 400, body: { ok: false, error: listed.error } };
      const normalized = withWorkspaceDirectories(listed.value);
      const items = Array.isArray(normalized) ? normalized : (normalized && Array.isArray(normalized.items) ? normalized.items : []);
      const item = items.find((entry) => entry && entry.workspaceId === workspaceId);
      if (!item) {
        return { status: 404, body: { ok: false, error: { code: 'workspace/not-found', message: '这个工作区不在这台机器上' } } };
      }
      const environmentId = typeof item.defaultEnvironmentId === 'string' ? item.defaultEnvironmentId : '';
      const existing = workspacePathsOf(item);
      if (!environmentId || !existing.length) {
        return { status: 400, body: { ok: false, error: { code: 'workspace/environment-unsupported', message: '当前宿主不支持多目录工作区' } } };
      }
      const target = nodePath.resolve(raw);
      if (!inAllowedZone(await allowedRoots(ctx), target)) {
        return { status: 403, body: { ok: false, error: { code: 'outside-allowed', message: '这个目录不在允许区里' } } };
      }
      const resources = existing.includes(target) ? existing : [...existing, target];
      const payload = { environmentId, resources: resources.map((dir) => ({ kind: 'dir', path: dir })) };
      const { value, error } = unwrap(await callWorkspace(ctx, 'updateEnvironment', payload));
      if (error) return { status: 400, body: { ok: false, error } };
      workspaceShortcutStateOf(ctx).lastRevision = '';
      return { status: 200, body: { ok: true, workspace: value && value.workspace, directories: resources } };
    });
    sendJson(res, result.status, result.body);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: { code: 'workspace-update-failed', message: error.message || '加入目录失败' } });
  }
}

/**
 * POST /api/mobile/v1/workspace/delete（token）{ workspaceId }
 * 透传宿主 workspace.delete：删除工作区登记，但保留目录和会话日志。
 */
async function handleDeleteWorkspace(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const workspaceId = body && typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
  if (!workspaceId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 workspaceId' } });
  }
  const { value, error } = unwrap(await callWorkspace(ctx, 'delete', { workspaceId }));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, ...(value || { deleted: true }) });
}

/**
 * POST /api/mobile/v1/workspace/move-session（token）{ workspaceId, sessionId, beforeSessionId? }
 * 透传宿主 workspace.insertSessionBefore，使移动端和桌面端共享工作区排序。
 */
async function handleMoveWorkspace(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const workspaceId = body && typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
  const beforeWorkspaceId = body && typeof body.beforeWorkspaceId === 'string' ? body.beforeWorkspaceId.trim() : '';
  if (!workspaceId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 workspaceId' } });
  const payload = { workspaceId, ...(beforeWorkspaceId ? { beforeWorkspaceId } : {}) };
  const { value, error } = unwrap(await callWorkspace(ctx, 'insertBefore', payload));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, workspaceIds: value && value.workspaceIds });
}

async function handleMoveSession(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const workspaceId = body && typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
  const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  const beforeSessionId = body && typeof body.beforeSessionId === 'string' ? body.beforeSessionId.trim() : '';
  if (!workspaceId || !sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 workspaceId 和 sessionId' } });
  }
  const payload = { workspaceId, sessionId, ...(beforeSessionId ? { beforeSessionId } : {}) };
  const { value, error } = unwrap(await callWorkspace(ctx, 'insertSessionBefore', payload));
  if (error) return sendJson(res, 400, { ok: false, error });
  invalidateSessionList(ctx);
  sendJson(res, 200, { ok: true, workspace: value && value.workspace });
}

/**
 * POST /api/mobile/v1/workspace/rename（token）{ workspaceId, title }
 * 透传宿主 workspace.rename：改工作区显示名（0.4 起允许与其他工作区重名）。
 * 返回 { workspace }。App 的 `renameWorkspace()` 一直在调这个地址，但在本次修复
 * 之前插件根本没注册它 —— 会话列表里的「重命名工作区」永远 404。
 */
async function handleRenameWorkspace(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const workspaceId = body && typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
  const title = body && typeof body.title === 'string' ? body.title.trim() : '';
  if (!workspaceId || !title) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 workspaceId 和 title' } });
  }
  const { value, error } = unwrap(await callWorkspace(ctx, 'rename', { workspaceId, title }));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, workspace: value && value.workspace });
}

/**
 * POST /api/mobile/v1/workspace/archive-session（token）{ sessionId, stopActivity? }
 * 透传宿主 workspace.archiveSession：把会话移入归档（日志保留、从工作区列表隐藏）。
 * 这是移动端唯一的「删除会话」语义，同样曾因未注册路由而对 App 返回 404。
 */
async function handleArchiveSession(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 sessionId' } });
  }
  // 归档在宿主侧本身是幂等的（重复归档同一会话状态不变），但仍按 requestId 重放：
  // 重投要拿到和第一次一样的结果，而不是让 App 再多等一次 RPC。
  const outcome = await withIdempotency(ctx, canonicalDeviceKey(req), requestIdOf(req, body), async () => {
    const payload = { sessionId, ...(body.stopActivity === true ? { stopActivity: true } : {}) };
    const source = sessionListSource(ctx);
    const { value, error } = unwrap(await callWorkspace(ctx, 'archiveSession', payload));
    if (error) return { status: 400, body: { ok: false, error } };
    const confirmed = sessionListSource(ctx) === source && (!value?.sessionId || value.sessionId === sessionId)
      && (!Array.isArray(value?.archivedSessionIds) || value.archivedSessionIds.includes(sessionId)) ? source : '';
    invalidateSessionList(ctx);
    noteDesktopArchive(ctx, sessionId, confirmed, true);
    return { status: 200, body: { ok: true, sessionId, ...(value || {}), sessionSource: confirmed } };
  });
  sendJson(res, outcome.status, outcome.body);
}

/**
 * 会话级开关写的公共骨架（取消归档 / 置顶 / 取消置顶三条共用）。
 *
 * 与 handleArchiveSession 完全同一套口径：请求体只要 sessionId；按 requestId 走幂等
 * 重放（宿主的这三个动词本身幂等，但重投要拿到和第一次一样的响应体）；成功后立刻作废
 * 会话列表缓存，否则 App 按完最长 10 秒里拿到的还是旧那一行，看着像没生效。
 *
 * 宿主回执分别是 `{ archivedSessionIds }` / `{ pinnedSessionIds }`（后者按「最近置顶的
 * 在前」排序），原样透传给 App——它据此立刻重排侧栏。
 */
async function runSessionFlagWrite(ctx, req, res, method) {
  const undo = method === 'unarchiveSession';
  const source = undo ? sessionListSource(ctx) : '';
  const body = await readJsonBody(req, 64 * 1024);
  const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (!sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 sessionId' } });
  }
  const guard = undo ? archiveWriteGuard(ctx, source, body) : null;
  if (guard && !guard.current()) return sendJson(res, guard.conflict.status, guard.conflict.body);
  const outcome = await withIdempotency(ctx, canonicalDeviceKey(req), requestIdOf(req, body), async () => {
    if (guard && !guard.current()) return guard.conflict;
    const { value, error } = unwrap(await callWorkspace(ctx, method, { sessionId }));
    if (guard && (!guard.current() || (value?.sessionId && value.sessionId !== sessionId))) return guard.conflict;
    if (error) return { status: 400, body: { ok: false, error } };
    invalidateSessionList(ctx);
    if (undo) noteDesktopArchive(ctx, sessionId, source, false);
    return { status: 200, body: { ok: true, ...(value || {}) }, ...(undo ? { source, sessionId } : {}) };
  });
  // 来源和编号仅随幂等结果保存，旧客户端拿到的响应形状不变。
  if (guard && (!guard.current() || (outcome.status === 200 && (outcome.source !== source || outcome.sessionId !== sessionId)))) {
    return sendJson(res, guard.conflict.status, guard.conflict.body);
  }
  sendJson(res, outcome.status, outcome.body);
}

/**
 * POST /api/mobile/v1/workspace/unarchive-session（token）{ sessionId }
 * 透传宿主 workspace.unarchiveSession：把会话移出归档集合（未归档的 id 是 no-op）。
 * 移动端此前没有任何取消归档入口，而归档又是移动端唯一的「删除」语义——归档错了
 * 就只能去桌面端捞回来。
 */
async function handleUnarchiveSession(ctx, req, res) {
  return runSessionFlagWrite(ctx, req, res, 'unarchiveSession');
}

/**
 * POST /api/mobile/v1/workspace/pin-session（token）{ sessionId }
 * 透传宿主 workspace.pinSession：把会话加进置顶集合（宿主侧对已归档会话报
 * `gateway/bad-request`，所以 App 的置顶入口在归档行上不出现）。
 */
async function handlePinSession(ctx, req, res) {
  return runSessionFlagWrite(ctx, req, res, 'pinSession');
}

/**
 * POST /api/mobile/v1/workspace/unpin-session（token）{ sessionId }
 * 透传宿主 workspace.unpinSession：把会话移出置顶集合（未置顶的 id 是 no-op）。
 */
async function handleUnpinSession(ctx, req, res) {
  return runSessionFlagWrite(ctx, req, res, 'unpinSession');
}

module.exports = {
  buildWorkspacesBody,
  handleMoveWorkspace,
  handleWorkspaces,
  handleListDirectory,
  handleDirectoryRoots,
  handleCreateDirectory,
  handleCreateWorkspace,
  handleAddWorkspaceDirectory,
  handleRenameWorkspace,
  handleDeleteWorkspace,
  handleMoveSession,
  handleArchiveSession,
  handleUnarchiveSession,
  handlePinSession,
  handleUnpinSession,
};
