// 本次改动：反馈 5844 续 —— 新建专用安全组只放行 22、7000、51887 三条，不再把整台机器开到 1/65535。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-sg-ports-'));
process.env.DSH_HOME = HOME;

const SOURCE = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');

/** 编译一份带 ensureSecurityGroup 导出的部署脚本，aliyun 调用换成假体。 */
function loadDeploy(reply) {
  const calls = [];
  const original = childProcess.execFile;
  childProcess.execFile = (_bin, args, _opts, cb) => {
    calls.push(args);
    cb(null, JSON.stringify(reply(args) || {}), '');
  };
  try {
    const mod = new Module(SOURCE, module);
    mod.filename = SOURCE;
    mod.paths = Module._nodeModulePaths(path.dirname(SOURCE));
    mod._compile(`${fs.readFileSync(SOURCE, 'utf8')}\nmodule.exports.ensureSecurityGroup = ensureSecurityGroup;\n`, SOURCE);
    return { deploy: mod.exports, calls };
  } finally {
    childProcess.execFile = original;
  }
}

function authorizedRanges(calls) {
  return calls
    .filter((args) => args.includes('AuthorizeSecurityGroup'))
    .map((args) => args[args.indexOf('--PortRange') + 1]);
}

test('新建安全组只逐条放行 22、7000、51887，不再出现 1/65535', async () => {
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'),
    JSON.stringify({ region: 'cn-chengdu', vpcId: 'vpc-1' }));
  const { deploy, calls } = loadDeploy((args) => (
    args.includes('CreateSecurityGroup') ? { SecurityGroupId: 'sg-new' } : {}
  ));

  const id = await deploy.ensureSecurityGroup();

  assert.equal(id, 'sg-new');
  assert.deepEqual(authorizedRanges(calls), ['22/22', '7000/7000', '51887/51887']);
  assert.ok(!calls.some((args) => args.includes('1/65535')), '不能再把整台机器一次开出去');
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(saved.securityGroupId, 'sg-new');
  assert.equal(saved.securityGroupOpen, undefined, '标记已随按端口放行一起移除');
});

test('逐条放行遇到 Duplicate 按已放行处理，不中断建组', async () => {
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'),
    JSON.stringify({ region: 'cn-chengdu', vpcId: 'vpc-1' }));
  const original = childProcess.execFile;
  let authorizes = 0;
  childProcess.execFile = (_bin, args, _opts, cb) => {
    if (args.includes('CreateSecurityGroup')) return cb(null, JSON.stringify({ SecurityGroupId: 'sg-new' }), '');
    authorizes += 1;
    if (authorizes === 2) return cb(new Error('exit 1'), '', 'Duplicate.SecurityGroupRule');
    return cb(null, '{}', '');
  };
  let deploy;
  try {
    const mod = new Module(SOURCE, module);
    mod.filename = SOURCE;
    mod.paths = Module._nodeModulePaths(path.dirname(SOURCE));
    mod._compile(`${fs.readFileSync(SOURCE, 'utf8')}\nmodule.exports.ensureSecurityGroup = ensureSecurityGroup;\n`, SOURCE);
    deploy = mod.exports;
    const id = await deploy.ensureSecurityGroup();
    assert.equal(id, 'sg-new');
    assert.equal(authorizes, 3, '三条端口都要尝试放行');
  } finally {
    childProcess.execFile = original;
  }
});
