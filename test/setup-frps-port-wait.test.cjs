// 2026-12-16：一键搭建 frps 那步的公网 7000 端口改为有界轮询，启动命令返回后端口晚几秒 bind 完成不再误判失败。
// 2026-12-16：实例一到 Running 首次 SSH 也改为有界重试探活，sshd 晚几秒就绪不再被 Connection closed 误判失败。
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

test('实例刚 Running 时 sshd 未就绪：前两次 Connection closed 后第三次成功，stepFrps 继续', async () => {
  seedSetup();
  const { stepFrps, waitSshReady } = await serverPromise;
  const base = fakeDeps();
  const results = [
    () => { throw new Error('Connection closed by 22'); },
    () => { throw new Error('Connection closed by 22'); },
    () => 'alpine',
  ];
  let calls = 0;
  const pauses = [];
  const sshFn = async (ip, command) => {
    if (command === 'id -un') return results[calls++]();
    return base.sshFn(ip, command);
  };
  const waitSsh = (ip, fn) => waitSshReady(ip, fn, {
    attempts: 5,
    interval: 1234,
    pause: async (ms) => { pauses.push(ms); },
  });
  // 这条只测 SSH 探活：端口探测注入假体探一次就通，别让它真去连 192.0.2.10:7000
  // （CI 上按默认 40×2s 真等，这里只需要放行）。
  let probeCalls = 0;
  const probe = async () => { probeCalls += 1; return true; };

  const secret = await stepFrps({ sshFn, scpFn: base.scpFn, waitSsh, probe });

  assert.match(secret, /^[0-9a-f]{48}$/);
  assert.equal(calls, 3, '前两次失败后第三次探活成功就该往下走');
  assert.deepEqual(pauses, [1234, 1234], '成功之后不再多等一轮');
  assert.equal(probeCalls, 1, 'SSH 就绪后仍要走一次端口探测才往下发 secret');
  assert.ok(base.commands.some((command) => command.includes('install.sh')));
});

test('SSH 始终连不上：到重试上限就停，报「检查安全组/密钥」而不是无限等', async () => {
  seedSetup();
  const { stepFrps, waitSshReady } = await serverPromise;
  const base = fakeDeps();
  let calls = 0;
  const pauses = [];
  const sshFn = async (ip, command) => {
    if (command === 'id -un') { calls += 1; throw new Error('Connection closed by 22'); }
    return base.sshFn(ip, command);
  };
  const waitSsh = (ip, fn) => waitSshReady(ip, fn, {
    attempts: 3,
    interval: 7,
    pause: async (ms) => { pauses.push(ms); },
  });

  await assert.rejects(stepFrps({ sshFn, scpFn: base.scpFn, waitSsh }), /检查安全组\/密钥/);

  assert.equal(calls, 3, '探到上限就收手，不能一直重试');
  assert.equal(pauses.length, 2, '最后一次失败后不再多睡一轮');
  assert.ok(!base.commands.some((command) => command.includes('install.sh')), 'SSH 没就绪就不该往下装 frps');
});

test('frps 那步首次 SSH 接的是有界探活，不再单次直连', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  assert.match(source, /async function waitSshReady/, '要有 SSH 有界探活助手');
  assert.match(source, /const who = await waitSsh\(ip, sshFn\)/, '首次 SSH 走有界探活');
  assert.doesNotMatch(source, /const who = await sshFn\(ip, 'id -un'\)/, '不能退回单次 SSH');
  assert.match(source, /检查安全组\/密钥/, '失败报错保留安全组/密钥语义');
});

test('frps 下载整包校验：对得上放行、对不上抛错并删掉坏包', async () => {
  const { verifyArchive } = await serverPromise;
  const crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-sha-'));
  const file = path.join(dir, 'frp.tar.gz');
  const bytes = Buffer.from('REAL-FRPS-ARCHIVE');
  const good = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(file, bytes);
  assert.doesNotThrow(() => verifyArchive(file, good));
  fs.writeFileSync(file, Buffer.from('TAMPERED'));
  assert.throws(() => verifyArchive(file, good), /校验失败/);
  assert.equal(fs.existsSync(file), false, '坏包必须当场删掉，不能留给下一轮 tar');
  assert.throws(() => verifyArchive(file, good), /读取 frps 下载包失败/, '文件不在也要明确报错');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('frps 那步下载完先校验再解压，且校验值取自 provision 那张表', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  const dl = source.indexOf("await exec('curl'");
  const verify = source.indexOf('verifyArchive(archive, FRP_LINUX_ASSET.sha256)');
  const untar = source.indexOf("await exec('tar'");
  assert.ok(dl >= 0 && verify > dl && untar > verify, '顺序必须是 curl → 校验 → tar，坏包不能进解压');
  assert.match(source, /require\('\.\.\/frpc\/provision\.cjs'\)/, '校验值来自 provision，不在两处各写一份');
});
