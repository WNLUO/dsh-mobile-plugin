// 2026-12-16：一键搭建 frps 那步的公网 7000 端口改为有界轮询，启动命令返回后端口晚几秒 bind 完成不再误判失败。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-frps-wait-'));
process.env.DSH_HOME = HOME;
const serverPromise = import('../lib/agent/setup-deploy-server.js');

function seedSetup() {
  const dir = path.join(HOME, 'mobile-deploy-frp');
  fs.mkdirSync(dir, { recursive: true });
  // 占位二进制让 prepareFiles 跳过 curl/tar，整个用例不碰公网。
  fs.writeFileSync(path.join(dir, 'frps'), '');
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify({ serverIp: '192.0.2.10' }));
}

function fakeDeps() {
  const commands = [];
  return {
    commands,
    sshFn: async (_ip, command) => {
      commands.push(command);
      if (command === 'id -un') return 'alpine';
      if (command.includes('install.sh')) return 'frps version 0.72.0\n';
      return '';
    },
    scpFn: async () => '',
  };
}

test('端口晚几秒才通：前两次失败后第三次成功，stepFrps 不再误判', async () => {
  seedSetup();
  const { stepFrps, waitTcpOpen } = await serverPromise;
  const results = [false, false, true];
  const singleCalls = [];
  const pauses = [];
  // 用假体替掉单次 tcpOpen 与计时，只验证「失败后继续等」这条链。
  const probe = (host, port) => waitTcpOpen(host, port, {
    attempts: 5,
    interval: 1234,
    probe: async (h, p) => { singleCalls.push([h, p]); return results.shift(); },
    pause: async (ms) => { pauses.push(ms); },
  });
  const { sshFn, scpFn, commands } = fakeDeps();

  const secret = await stepFrps({ sshFn, scpFn, probe });

  assert.match(secret, /^[0-9a-f]{48}$/);
  assert.equal(singleCalls.length, 3, '失败两次后第三次探到通就该往下走');
  assert.deepEqual(singleCalls.map(([host, port]) => [host, port]), [
    ['192.0.2.10', 7000], ['192.0.2.10', 7000], ['192.0.2.10', 7000],
  ]);
  assert.deepEqual(pauses, [1234, 1234], '成功之后不再多等一轮');
  assert.ok(commands.some((command) => command.includes('install.sh')));
  const state = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(state.frpVersion, '0.72.0');
});

test('端口始终连不通：到重试上限就停，报「检查安全组」而不是无限等', async () => {
  seedSetup();
  const { stepFrps, waitTcpOpen } = await serverPromise;
  let singleCalls = 0;
  const pauses = [];
  const probe = (host, port) => waitTcpOpen(host, port, {
    attempts: 3,
    interval: 7,
    probe: async () => { singleCalls += 1; return false; },
    pause: async (ms) => { pauses.push(ms); },
  });
  const { sshFn, scpFn } = fakeDeps();

  await assert.rejects(stepFrps({ sshFn, scpFn, probe }), /检查安全组/);

  assert.equal(singleCalls, 3, '探到上限就收手，不能一直重试');
  assert.equal(pauses.length, 2, '最后一次失败后不再多睡一轮');
});

test('frps 那步接的是有界探活，仍保留原来的安全组报错语义', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  assert.match(source, /async function waitTcpOpen/, '要有有界轮询助手');
  assert.match(source, /if \(!await probe\(ip, FRP_CONTROL_PORT\)\) throw new Error\('frps 已启动，但公网 7000 端口连不通，检查安全组'\)/);
  assert.doesNotMatch(source, /if \(!await tcpOpen\(ip, FRP_CONTROL_PORT\)\)/, '不能退回单次探测');
});
