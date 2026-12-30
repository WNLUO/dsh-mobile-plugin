// 2026-12-31：写回新增最终公网 health 复核注入点 finalHealthFn，写回桩补这一项。
// 2026-12-15：一键搭建第八步换代存活心跳：旧代还在跑时新代不误判卡死重跑，真中断仍按 15 分钟恢复。
// 2026-12-15：重置把订单/实例等云侧状态一并清掉；镜像 sha512 校验不再依赖 Windows 没有的 shasum。
// 2026-12-15：写回不再调用发布包里没有的 scripts/agent-network.mjs，改在 lib 内联走本机匿名口。
// 2026-12-19：预检认 profile 容忍 aliyun CLI 给当前行加的尾星标，带星/不带星都能识别为已写入。
// 2026-12-19：写回等 frp 首下时 headersTimeout 触发的 fetch failed 也按续等处理，真网络错误仍当场失败。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-heartbeat-'));
process.env.DSH_HOME = HOME;

const STEP_IDS = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];

function runningState(updatedAt) {
  return {
    status: 'running', step: 1,
    steps: STEP_IDS.map((id, index) => ({
      id, label: id, status: index === 0 ? 'done' : index === 1 ? 'running' : 'pending',
    })),
    error: '', notice: '', updatedAt,
  };
}

test('旧代还在跑（心跳新鲜）时，新代不把超时的 running 判成卡死重跑', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  fs.writeFileSync(path.join(HOME, 'mobile-deploy-state.json'), JSON.stringify(runningState(Date.now() - 2 * 60 * 60_000)));
  fs.writeFileSync(mod.heartbeatFile(), String(Date.now()));

  const state = await mod.resumeAfterPayment();

  assert.equal(state.status, 'running');
  assert.equal(state.steps[1].status, 'running');
  assert.equal(state.notice, '');
});

test('心跳过期（真中断）时，仍按原规则退回当前步骤重跑', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  fs.writeFileSync(path.join(HOME, 'mobile-deploy-state.json'), JSON.stringify(runningState(Date.now() - 2 * 60 * 60_000)));
  fs.writeFileSync(mod.heartbeatFile(), String(Date.now() - 60 * 60_000));

  const state = await mod.resumeAfterPayment();

  assert.equal(state.status, 'idle');
  assert.equal(state.steps[1].status, 'pending');
  assert.match(state.notice, /自动恢复/);
});

test('重置清掉订单与实例状态，保留用户选的区域与计费档', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  const setup = {
    region: 'cn-chengdu', billing: 'subscription', done: true,
    orderId: 'order-1', instanceId: 'i-1', imageId: 'm-1',
    securityGroupId: 'sg-1', vSwitchId: 'vsw-1', serverIp: '1.2.3.4',
    notice: '上次失败', noticeAt: 1,
    // 损坏标记与云侧 ID 都要随重置清掉，否则读回后 driveToCompletion 永久报错 / 拿旧实例续跑。
    configError: '坏档', eipAssociated: true, allocationId: 'eip-1',
    orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu', frpPorts: [7000],
  };
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify(setup));
  const after = mod.resetState();
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(after.status, 'idle');
  assert.equal(saved.region, 'cn-chengdu');
  assert.equal(saved.billing, 'subscription');
  for (const key of ['done', 'orderId', 'instanceId', 'imageId', 'securityGroupId', 'vSwitchId', 'serverIp',
    'notice', 'noticeAt', 'configError', 'eipAssociated', 'allocationId', 'orderChargeType', 'orderRegion', 'frpPorts']) {
    assert.ok(!(key in saved), `${key} 应随重置清掉`);
  }
});

test('镜像 sha512 用 node crypto，与平台命令无关', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  const file = path.join(HOME, 'sha512-input.bin');
  fs.writeFileSync(file, 'abc');
  assert.equal(await mod.sha512File(file),
    'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a' +
    '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f');
});

test('写回不再依赖发布包外的脚本，直接打本机匿名口', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  assert.doesNotMatch(source, /agent-network\.mjs/, '发布包不带 scripts/，写回不能再 exec 那个脚本');
  assert.match(source, /\/api\/relay\/agent\/frp/, '写回要走已有的本机匿名口');
});

test('手工标记完成必须在失败或待执行步骤上，运行中不许覆盖', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  fs.writeFileSync(path.join(HOME, 'mobile-deploy-state.json'), JSON.stringify({
    status: 'running', step: 0,
    steps: STEP_IDS.map((id, index) => ({ id, label: id, status: index === 0 ? 'pending' : 'pending' })),
    error: '', notice: '', updatedAt: Date.now(),
  }));
  assert.throws(() => mod.completeStep('precheck', 'done'), /部署正在执行/);
  const latest = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-deploy-state.json'), 'utf8'));
  assert.equal(latest.steps[0].status, 'pending');
});

test('卡住/等待有主动通知与有界等待，不再只写状态', () => {
  const deploy = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  const notify = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-notify.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  assert.match(deploy, /async function notifyAI/, '执行器要能自己叫 AI');
  assert.match(deploy, /ensurePaymentWatch/, '等付款要有界轮询');
  assert.match(deploy, /LONG_STEP_NOTIFY_MS/, '长步骤要有超时提醒');
  assert.doesNotMatch(deploy, /只有 status=error 才需要接手/);
  assert.doesNotMatch(notify, /只有 status=error 才需要接手/);
  assert.match(page, /叫 AI 看看/, '页面要有手动呼救入口');
  assert.match(page, /我已付款，重新检查/, '付款未检测到时要有明确入口');
  assert.match(page, /超过 5 分钟/, '页面要说清等待时长');
  assert.doesNotMatch(page, /patch\(\{ \.\.\.reply\.state/, '不能把旧快照整份回写盖掉云侧 ID');
});

test('授权完成后点下一步做权限自检，不再拿凭证空值把人踢回填写页', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  const perms = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-permissions.js'), 'utf8');
  // 2026-12-17 需求变更：第 4 步改主账号浏览器授权，旧的 RAM 截图翻页与 credVerified 标记删除。
  // 权限自检改由授权完成后点「下一步」触发，凭证状态只认本机 aliyun-oauth 口。
  assert.match(page, /setup-permissions\?region=/, '授权后要调权限自检口');
  assert.match(page, /oauth\?\.status !== 'done'/, '授权未完成不放行下一步');
  assert.doesNotMatch(page, /credVerified/, '不再有旧凭证标记');
  // 2026-12-20 需求变更（用户要求付款前就能探出 OSS 未开通）：只读 ls 探不出来，改写侧建桶探测。
  assert.match(perms, /ossWriteProbe/, 'OSS 权限要真发一次写侧探测');
  assert.match(perms, /GetCdtInternetServiceStatus/, 'CDT 公网流量开通状态要真查一次');
  assert.match(perms, /'ram', 'ListUsers'/, 'RAM 权限要真发一条只读请求');
  assert.match(perms, /ok: checks\.every/, '全部通过才算通过');
});

test('地域查询缺 CLI 与 OSS 未开通都给可读提示，付款入口等订单生成', () => {
  const regions = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-regions.js'), 'utf8');
  const cli = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'aliyun-bin.js'), 'utf8');
  const deploy = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  const guide = fs.readFileSync(path.join(__dirname, '..', 'config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md'), 'utf8');
  // 需求变更（2026-12-17 本机环境预取）：CLI 解析收进共享模块，地域/余额/部署共用一份，
  // 提前下载到插件工具目录的那份优先。断言钉住解析来源与用解析结果预检，不再是裸名 aliyun。
  assert.match(cli, /resolveExecutable\('aliyun'/, 'CLI 要解析绝对路径，GUI/Dock 拉起才能用');
  assert.match(regions, /execFileSync\(aliyunBin\(\)/, '地域查询要用解析出的路径预检本机 CLI');
  assert.doesNotMatch(regions, /execFileSync\('aliyun'/, '不能退回裸名，GUI 拉起会因 PATH 缺失误报未安装');
  assert.match(regions, /ok: false/, '缺 CLI 要回可区分错误');
  assert.match(deploy, /UserDisable/, 'OSS 未开通要映射成可读引导');
  assert.match(guide, /UserDisable/, '技能指南要写清开通 OSS');
  assert.doesNotMatch(guide, /scripts\/agent-network\.mjs frp-import/, '指南不能再叫 AI 用发布包外脚本');
  assert.match(page, /catalogError/, '地域价格失败要有错误态');
  assert.match(page, /重试查询/, '地域价格失败要能步内重试');
  // 2026-12-17 需求变更：下单挪到第 7 步后，只凭订单号不够——未付款的 awaiting-payment
  // 也必须拦住，用户付款并由后台确认后才能进下一步。断言随之改严，不是放宽实现。
  assert.match(page, /const paymentReady = state\.billing === 'payg'/, '付款页要有统一的付款就绪判据');
  assert.match(page, /!\['awaiting-payment', 'error'\]\.includes/, '未付款或订单异常不能放行');
  assert.match(page, /state\.step === 7 && !paymentReady/, '下一步用付款就绪判据门禁');
});

/** 模块加载时就把 execFile 抄进局部常量：先挂假体再编译；profileWritten 没导出，编译后补一行导出。 */
function loadProfileWritten(stdout) {
  const original = childProcess.execFile;
  childProcess.execFile = (bin, args, _opts, cb) => {
    if (args[0] === 'configure' && args[1] === 'list') { cb(null, stdout, ''); return; }
    cb(null, '', '');
  };
  try {
    const filename = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');
    const source = fs.readFileSync(filename, 'utf8');
    const changed = `${source}\nmodule.exports.profileWritten = profileWritten;\n`;
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(changed, filename);
    return mod.exports.profileWritten;
  } finally {
    childProcess.execFile = original;
  }
}

test('预检认 profile：当前行的尾星标不影响，带星与不带星都识别为已写入', async () => {
  const starred = loadProfileWritten([
    'Profile | Credential | Region',
    'default | default-ak | cn-hangzhou',
    'opc-test * | test-ak | cn-chengdu',
  ].join('\n'));
  assert.equal(await starred(), true, 'aliyun CLI 3.6.8 给当前 profile 加的尾星标不能拦下预检');

  const plain = loadProfileWritten([
    'Profile | Credential | Region',
    'opc-test | test-ak | cn-chengdu',
  ].join('\n'));
  assert.equal(await plain(), true, '不带星的原样也要识别为已写入');
});

/** 写回用例前置：HOME 里要有 serverIp 和 48 位 token；fetch / waitLinked 全用桩，不碰真网络。 */
function writebackFixture() {
  fs.mkdirSync(path.join(HOME, 'mobile-deploy-frp'), { recursive: true });
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify({ serverIp: '1.2.3.4' }));
  fs.writeFileSync(path.join(HOME, 'mobile-deploy-frp', 'frp-token'), 'a'.repeat(48));
  return require('../lib/agent/setup-deploy-server.js');
}

function writebackDeps(postImpl, waitLinkedImpl) {
  const fetchImpl = async (url, opts) => {
    if (opts?.method === 'POST') return postImpl(url, opts);
    return { ok: true, status: 200, json: async () => ({ enabled: true, ok: true }) };
  };
  return {
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 51887 }),
    waitLinked: waitLinkedImpl || (async (host, port, ip) => ({
      remote: `${ip}:51887`, health: { apiVersion: '1.0.0' },
    })),
    waitHealthFn: async () => ({ apiVersion: '1.0.0' }),
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  };
}

test('写回撞上 headersTimeout 的 fetch failed 也走续等，不当场失败', async () => {
  const server = writebackFixture();
  let posted = 0;
  let waited = 0;
  let laterStatus = 0;
  const deps = writebackDeps(
    () => {
      posted += 1;
      if (posted === 1) throw new TypeError('fetch failed');
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    async (host, port, ip) => {
      waited += 1;
      // 续等时再读一次状态口，这时链路已经恢复（第二次返回正常响应）。
      const res = await deps.fetchImpl(`http://${host}:${port}/api/relay/status`);
      assert.equal(res.ok, true);
      laterStatus += 1;
      return { remote: `${ip}:51887`, health: { apiVersion: '1.0.0' } };
    },
  );
  const result = await server.stepWriteback(deps);
  assert.equal(posted, 1, '写回只 POST 一次');
  assert.equal(waited, 1, 'fetch failed 必须走 waitLinked 续等，不能当场失败');
  assert.equal(laterStatus, 1, '续等时状态口恢复');
  assert.equal(result.remote, '1.2.3.4:51887');
});

test('写回 HTTP 非 2xx 与 ok:false 仍当场失败，不吞成续等', async () => {
  const server = writebackFixture();
  for (const reply of [
    { ok: false, status: 500, body: { ok: false } },
    { ok: true, status: 200, body: { ok: false } },
  ]) {
    let waited = 0;
    const deps = writebackDeps(
      () => ({ ok: reply.ok, status: reply.status, json: async () => reply.body }),
      async () => { waited += 1; return {}; },
    );
    await assert.rejects(server.stepWriteback(deps), /写回插件失败/);
    assert.equal(waited, 0, '非 2xx / ok:false 不能走续等');
  }
});

test('写回真网络错误（DNS）仍当场失败，不吞成续等', async () => {
  const server = writebackFixture();
  let waited = 0;
  const deps = writebackDeps(
    () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); },
    async () => { waited += 1; return {}; },
  );
  await assert.rejects(server.stepWriteback(deps), /ENOTFOUND/);
  assert.equal(waited, 0, 'DNS 失败不能走续等');
});

test('写回 AbortSignal 超时仍走续等，老行为不回归', async () => {
  const server = writebackFixture();
  let waited = 0;
  const deps = writebackDeps(
    () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); },
    async (host, port, ip) => {
      waited += 1;
      return { remote: `${ip}:51887`, health: { apiVersion: '1.0.0' } };
    },
  );
  const result = await server.stepWriteback(deps);
  assert.equal(waited, 1, 'AbortSignal 超时仍要走续等');
  assert.equal(result.remote, '1.2.3.4:51887');
});

// 2026-12-27：反馈 8078:23845 —— 长步骤「仍在执行」通知必须先复核最新状态，别盖在真失败后面。
test('长步骤通知前复核状态：步骤已失败、已换代或未到阈值都不发', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  const base = { generation: 3, status: 'running', steps: [{ id: 'writeback', status: 'running' }] };
  const at = (elapsedMs) => ({ generation: 3, stepId: 'writeback', elapsedMs });

  assert.equal(mod.shouldNotifyLongStep(base, at(6 * 60_000)), true, '同一代且仍在跑才发');
  assert.equal(mod.shouldNotifyLongStep({ ...base, status: 'error' }, at(6 * 60_000)), false, '整步已失败就不能再说仍在执行');
  assert.equal(mod.shouldNotifyLongStep({ ...base, steps: [{ id: 'writeback', status: 'error' }] }, at(6 * 60_000)), false, '这一步已失败不能发');
  assert.equal(mod.shouldNotifyLongStep({ ...base, steps: [{ id: 'writeback', status: 'done' }] }, at(6 * 60_000)), false, '这一步已完成不能发');
  assert.equal(mod.shouldNotifyLongStep({ ...base, generation: 4 }, at(6 * 60_000)), false, '换代后旧心跳不许发');
  assert.equal(mod.shouldNotifyLongStep(base, at(60_000)), false, '没到阈值不发');
  assert.equal(mod.shouldNotifyLongStep(null, at(6 * 60_000)), false, '读不到状态就不发，宁缺勿错');

  // 判据还不够：调用点必须真的先复核再发，否则纯函数写对了也白搭。
  const deploy = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  assert.match(deploy, /if \(!shouldNotifyLongStep\(state\(\), \{ generation: gen, stepId: step\.id, elapsedMs: elapsed \}\)\) return;/,
    '长步骤通知发出前必须复核最新状态');
});
