// 2026-12-28：读盘迁移把旧版固化的已下线推送入口、凭据与只属于它的发件箱一次清掉。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-push-retired-'));
const savedHome = process.env.DSH_HOME;
const savedUrl = process.env.DSH_PUSH_URL;
process.env.DSH_HOME = home;
delete process.env.DSH_PUSH_URL;
const core = require('../lib/relay/core.js');
const { removeRetiredPushOutbox } = require('../lib/mobile/push-retired.cjs');

test.after(() => {
  if (savedHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = savedHome;
  if (savedUrl === undefined) delete process.env.DSH_PUSH_URL; else process.env.DSH_PUSH_URL = savedUrl;
  fs.rmSync(home, { recursive: true, force: true });
});

const outboxFile = () => path.join(home, 'mobile-push-outbox.json');
const putOutbox = () => fs.writeFileSync(outboxFile(), JSON.stringify({
  version: 1,
  entries: [{ eventId: 'old:turn:1:completed', instanceId: 'inst-old', payload: { kind: 'completed' }, attempts: 292 }],
}));

test('读到旧版固化的已下线推送入口：清空四个字段并落盘，同时删掉积压发件箱', () => {
  core.saveState({
    ...core.defaultState(),
    instanceId: 'inst-old',
    relayUrl: 'https://relay.test',
    relayUrls: ['https://relay.test'],
    controlUrl: 'https://control.test',
    pushUrl: 'https://aihub-app-push.uxu.me/',
    pushSendKey: 'send-old',
    pushRegisterKey: 'reg-old',
    pushSecret: 'secret-old',
  });
  putOutbox();

  const state = core.loadState();
  for (const key of ['pushUrl', 'pushSendKey', 'pushRegisterKey', 'pushSecret']) {
    assert.equal(state[key], '', `${key} 必须清空`);
  }
  assert.equal(state.instanceId, 'inst-old', '其余配置原样保留');
  assert.equal(state.relayUrl, 'https://relay.test');
  assert.equal(state.controlUrl, 'https://control.test');
  assert.equal(fs.existsSync(outboxFile()), false, '为已下线入口积压的通知没有补发对象，直接删掉');

  const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'relay.json'), 'utf8'));
  assert.equal(onDisk.pushUrl, '', '清理结果要落盘，下次启动不用再迁一遍');
  assert.equal(onDisk.pushSendKey, '');
  assert.equal(onDisk.pushRegisterKey, '');
  assert.equal(onDisk.pushSecret, '');
  assert.equal(onDisk.relayUrl, 'https://relay.test');
});

test('正常的推送配置与其他发件箱不受迁移影响', () => {
  core.saveState({
    ...core.defaultState(),
    instanceId: 'inst-live',
    pushUrl: 'https://push.test',
    pushSendKey: 'send-live',
    pushRegisterKey: 'reg-live',
    pushSecret: 'secret-live',
  });
  putOutbox();

  const state = core.loadState();
  assert.equal(state.pushUrl, 'https://push.test');
  assert.equal(state.pushSendKey, 'send-live');
  assert.equal(state.pushRegisterKey, 'reg-live');
  assert.equal(state.pushSecret, 'secret-live');
  assert.equal(fs.existsSync(outboxFile()), true);
  assert.equal(JSON.parse(fs.readFileSync(outboxFile(), 'utf8')).entries.length, 1);
});

test('运行环境显式指到另一个推送入口时只清旧配置，不删盘上发件箱', () => {
  putOutbox();
  process.env.DSH_PUSH_URL = 'https://push-new.test';
  try {
    assert.equal(removeRetiredPushOutbox(), false);
    assert.equal(fs.existsSync(outboxFile()), true);
  } finally {
    delete process.env.DSH_PUSH_URL;
  }
  assert.equal(removeRetiredPushOutbox(), true);
  assert.equal(fs.existsSync(outboxFile()), false);
});

test('只读目录里读盘迁移写盘失败也不把原本可读的配置变成启动异常', () => {
  core.saveState({
    ...core.defaultState(),
    pushUrl: 'https://aihub-app-push.uxu.me/',
    pushSendKey: 'send-old',
    instanceId: 'inst-ro',
  });
  fs.chmodSync(home, 0o500);
  try {
    const state = core.loadState();
    assert.equal(state.pushUrl, '');
    assert.equal(state.pushSendKey, '');
    assert.equal(state.instanceId, 'inst-ro');
  } finally {
    fs.chmodSync(home, 0o700);
  }
});
