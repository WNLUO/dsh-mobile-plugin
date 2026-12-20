// 本次改动：反馈 5844 续 —— 上传后配置文件降到 600、装完删掉服务器上的 /tmp/dsh-frp。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-tempdir-'));
process.env.DSH_HOME = HOME;
const serverPromise = import('../lib/agent/setup-deploy-server.js');
const FRPS_BYTES = Buffer.from('FAKE-FRPS-BINARY');

function seedSetup() {
  fs.mkdirSync(path.join(HOME, 'mobile-deploy-frp'), { recursive: true });
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify({ serverIp: '192.0.2.10' }));
}

function fakeDeps(events) {
  return {
    resolveFrps: async () => FRPS_BYTES,
    uploadFn: async () => { events.push('upload'); return ''; },
    scpFn: async () => { events.push('scp'); return ''; },
    sshFn: async (_ip, command) => {
      events.push(command);
      if (command === 'id -un') return 'alpine';
      if (command.includes('install.sh')) return 'frps version 0.72.0\n';
      return '';
    },
  };
}

test('上传后先 chmod 600 frps.toml，装完删掉服务器临时目录', async () => {
  seedSetup();
  const { stepFrps } = await serverPromise;
  const events = [];
  const deps = fakeDeps(events);

  await stepFrps({ ...deps, probe: async () => true });

  const scp = events.indexOf('scp');
  const chmod = events.indexOf('chmod 600 /tmp/dsh-frp/frps.toml');
  const install = events.findIndex((item) => String(item).includes('install.sh'));
  const cleanup = events.indexOf('rm -rf /tmp/dsh-frp');
  assert.ok(scp >= 0, '配置文件要经 scp 上传');
  assert.ok(chmod > scp, 'chmod 必须在上传之后');
  assert.ok(install > chmod, '权限收紧要在执行安装脚本之前');
  assert.ok(cleanup > install, '安装完成后删掉临时目录');
});
