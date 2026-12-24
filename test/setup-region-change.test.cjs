// 2026-12-18：反馈 4989 —— 页面回退到第 6 步改地域后，image 步已是 done 不会重跑，
// 旧地域的 imageId / 密钥 / 交换机 / 实例仍被拿去新地域用，最后只能手动清理 + reset。
// 这里锁住：镜像导入时记下 deployRegion，发现地域变了就清空地域级产物、部署步骤退回起点。
// 2026-12-18：导入镜像的临时桶记录不跟着地域清掉，留给下一次镜像步骤按记录的地域删，
// 否则换地域后旧桶和残留分片就再没人知道。
// 本次改动：反馈 7123:21417 —— 导入结果按步骤级地域局部写回，钉住 imageId/deployRegion 同处落盘。
// 本次改动：反馈 7265:21840 —— 页面通用回写不带 region，外部改地域后不被旧 state.region 盖回。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-region-change-'));
process.env.DSH_HOME = HOME;

const SOURCE = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');

const deploy = import('../lib/agent/setup-deploy.js');

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function oldRegionSetup(overrides = {}) {
  return {
    region: 'cn-shanghai',
    deployRegion: 'cn-chengdu',
    workspace: '/tmp/workspace',
    model: 'test-model',
    imageId: 'm-chengdu',
    imageBucket: 'dsh-mobile-oss',
    imageBucketRegion: 'cn-chengdu',
    imageObject: 'alpine.qcow2',
    keyPairName: 'dsh-mobile-key',
    vpcId: 'vpc-chengdu',
    vSwitchId: 'vsw-chengdu',
    securityGroupId: 'sg-chengdu',
    instanceId: 'i-chengdu',
    serverIp: '192.0.2.10',
    allocationId: 'eip-chengdu',
    eipAssociated: true,
    orderId: '202612180000001',
    orderChargeType: 'PrePaid',
    orderRegion: 'cn-chengdu',
    instanceCreatedAt: 1766000000000,
    frpRunning: true,
    frpRemoteAddress: '192.0.2.10:7000',
    frpVersion: '0.72.0',
    healthCheckedAt: 1766000001000,
    done: true,
    ...overrides,
  };
}

function deployState(stepsDone, overrides = {}) {
  const ids = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];
  return {
    status: 'idle',
    step: 0,
    steps: ids.map((id) => ({ id, label: id, status: stepsDone.includes(id) ? 'done' : 'pending' })),
    error: '',
    notice: '',
    updatedAt: Date.now(),
    generation: 7,
    ...overrides,
  };
}

test('地域从 cn-chengdu 改成 cn-shanghai：旧地域产物全清、步骤退回起点、代次递增', async () => {
  const { reconcileRegion, state } = await deploy;
  writeJson(SETUP_FILE, oldRegionSetup());
  writeJson(DEPLOY_FILE, deployState(['precheck', 'image']));

  assert.equal(reconcileRegion(), true);

  const setup = readJson(SETUP_FILE);
  for (const key of ['imageId', 'keyPairName', 'vpcId', 'vSwitchId',
    'securityGroupId', 'instanceId', 'serverIp', 'allocationId', 'eipAssociated',
    'orderId', 'orderChargeType', 'orderRegion', 'instanceCreatedAt',
    'frpRunning', 'frpRemoteAddress', 'frpVersion', 'healthCheckedAt']) {
    assert.equal(setup[key], undefined, `${key} 是旧地域的产物，必须清掉`);
  }
  assert.equal(setup.imageBucket, 'dsh-mobile-oss', '临时桶记录要留下，下一次镜像步骤才清得掉');
  assert.equal(setup.imageObject, 'alpine.qcow2');
  assert.equal(setup.imageBucketRegion, 'cn-chengdu', '清桶要按建桶时的地域，不能拿新地域去删');
  assert.equal(setup.deployRegion, 'cn-shanghai', '清完记下新地域，同地域再跑不再重复清');
  assert.equal(setup.done, undefined, '换了地域就不是部署完成态');
  assert.equal(setup.workspace, '/tmp/workspace', '与地域无关的配置不能被误删');
  assert.equal(setup.region, 'cn-shanghai');
  assert.match(setup.notice, /不会自动删除/);
  assert.match(setup.notice, /计费/);

  const next = readJson(DEPLOY_FILE);
  assert.equal(next.generation, 8);
  assert.equal(next.status, 'idle');
  assert.ok(next.steps.every((step) => step.status === 'pending'), '镜像与实例都要按新地域重来');
  assert.match(next.notice, /不会自动删除/);
  assert.ok(state().steps.every((step) => step.status === 'pending'));
});

test('同地域不清任何东西，也不动代次与步骤状态', async () => {
  const { reconcileRegion } = await deploy;
  const setup = oldRegionSetup({ region: 'cn-chengdu', deployRegion: 'cn-chengdu' });
  writeJson(SETUP_FILE, setup);
  writeJson(DEPLOY_FILE, deployState(['precheck', 'image']));

  assert.equal(reconcileRegion(), false);

  const kept = readJson(SETUP_FILE);
  assert.equal(kept.imageId, 'm-chengdu');
  assert.equal(kept.instanceId, 'i-chengdu');
  assert.equal(kept.vSwitchId, 'vsw-chengdu');
  assert.equal(kept.orderId, '202612180000001');

  const next = readJson(DEPLOY_FILE);
  assert.equal(next.generation, 7);
  assert.equal(next.steps.find((step) => step.id === 'image').status, 'done');
});

test('老状态没有 deployRegion 时用下单快照 orderRegion 认出旧地域', async () => {
  const { reconcileRegion } = await deploy;
  const setup = oldRegionSetup();
  delete setup.deployRegion;
  writeJson(SETUP_FILE, setup);
  writeJson(DEPLOY_FILE, deployState(['precheck', 'image', 'instance']));

  assert.equal(reconcileRegion(), true);

  const cleared = readJson(SETUP_FILE);
  assert.equal(cleared.instanceId, undefined);
  assert.equal(cleared.orderRegion, undefined);
  assert.equal(cleared.deployRegion, 'cn-shanghai');
});

test('resetState 与换地域共用同一份清空清单，不再各写一份', async () => {
  const { resetState } = await deploy;
  writeJson(SETUP_FILE, oldRegionSetup({ deployRegion: 'cn-shanghai' }));
  writeJson(DEPLOY_FILE, deployState(['precheck', 'image', 'instance'], { status: 'done' }));

  const next = resetState();

  const setup = readJson(SETUP_FILE);
  for (const key of ['imageId', 'keyPairName', 'vpcId', 'vSwitchId', 'securityGroupId', 'instanceId',
    'serverIp', 'allocationId', 'eipAssociated', 'orderId', 'orderChargeType', 'orderRegion',
    'instanceCreatedAt', 'deployRegion', 'frpRunning', 'done', 'keyFile']) {
    assert.equal(setup[key], undefined, `reset 后 ${key} 必须清掉`);
  }
  assert.equal(next.generation, 8);
  assert.ok(next.steps.every((step) => step.status === 'pending'));
});

test('镜像导入成功时同时落 imageId 与 deployRegion，且先于写回', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const image = source.indexOf('imageId: imported.ImageId');
  const regionAt = source.indexOf('deployRegion: stepRegion', image);
  const objectAt = source.indexOf('imageObject: object', regionAt);
  const write = source.indexOf('})', source.indexOf('imageBucketRegion: stepRegion', objectAt));
  assert.ok(image >= 0, 'ImportImage 成功后必须落 imageId');
  assert.ok(regionAt > image, 'deployRegion 要跟 imageId 一起落');
  assert.ok(objectAt > regionAt, 'imageObject 也要跟导入结果一起落');
  assert.ok(write > objectAt, '各字段写回前都要赋值');
  assert.match(source, /早于 deployRegion 落盘的老状态也补记一次/, '复用可用镜像时补记地域，老状态也能认出来');
});

test('三条入口都在取 start 之前对账地域，改完立刻返回新状态', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const completion = source.slice(source.indexOf('async function driveToCompletion'), source.indexOf('async function driveToOrder'));
  assert.match(completion, /reconcileRegion\(\)[\s\S]*?let start = state\(\)/, 'driveToCompletion 先对账再取 start');
  const order = source.slice(source.indexOf('async function driveToOrder'), source.indexOf('function resumeAfterPayment'));
  assert.match(order, /reconcileRegion\(\)[\s\S]*?let start = state\(\)/, 'driveToOrder 先对账再取 start');
  const next = source.slice(source.indexOf('async function runNext'), source.indexOf('function registerAgentDeployRoutes'));
  assert.match(next, /async function runNext\(\) \{\s*\n\s*if \(reconcileRegion\(\)\) return state\(\);/, 'runNext 开头也先对账');
});

test('页面通用回写不带 region，外部改地域后不被旧值盖回；用户明确选地域才单独提交', async () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  const payload = page.slice(
    page.indexOf('const payload: Record<string, unknown>'),
    page.indexOf("apiPost<StateReply>('/api/relay/agent/setup-state', payload"),
  );
  assert.ok(payload.length > 0, '通用回写 payload 还在');
  assert.doesNotMatch(payload, /\bregion\s*:/, '通用回写不能带 region');
  assert.match(page, /const submitRegion = \(value: string\) => \{[\s\S]*?apiPost<StateReply>\('\/api\/relay\/agent\/setup-state', \{ region: value \}\)/,
    '明确选地域时单独提交 region');
  assert.equal((page.match(/submitRegion\(/g) || []).length, 3, '对齐 / 点选 / 确认下一步都要单独提交 region');

  writeJson(SETUP_FILE, { region: 'cn-chengdu', step: 7 });
  let handler;
  const post = async (body) => {
    let result;
    const { registerAgentSetupStateRoutes } = await import('../lib/agent/setup-state.js');
    registerAgentSetupStateRoutes({
      registerRoute: (route) => { handler = route.handler; },
      localOnly: (_methods, fn) => fn,
      readJson: async () => body,
      sendJson: (_res, status, payload) => { result = { status, payload }; },
    });
    await handler({}, {});
    return result;
  };
  await post({ region: 'cn-hangzhou' });
  const afterGeneric = await post({ step: 8, scope: 'cn', billing: 'payg', done: false });
  assert.equal(afterGeneric.status, 200);
  assert.equal(afterGeneric.payload.state.region, 'cn-hangzhou', '外部改的新地域不能被通用回写盖回');
  assert.equal(afterGeneric.payload.state.step, 8, '通用回写仍能推进页面 step');
  const afterExplicit = await post({ region: 'cn-chengdu' });
  assert.equal(afterExplicit.payload.state.region, 'cn-chengdu', '用户明确选地域时单独提交才改地域');
  assert.equal(afterExplicit.payload.state.step, 8);
});
