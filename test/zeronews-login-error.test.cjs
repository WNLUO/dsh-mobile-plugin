// 2026-11-29：permission denied 不再误报成设备名额满 / 管理员拒绝，单列本机目录不可写提示。
// ZeroNews 登录报错分类：本机目录权限与控制台准入是两回事，其余分类行为保持原样。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loginErrorHint, friendlyAuthError } = require('../lib/zeronews/login-error.cjs');

const DENIED_ACTION = /请到控制台「关联客户端」检查/;

test('permission denied 归到本机工作目录不可写，不再误报成设备未被允许接入', () => {
  const denied = friendlyAuthError('denied');
  for (const raw of ['permission denied', 'Permission denied', 'open /etc/zeronews failed: permission denied',
    'mkdir: permission denied', 'permission_denied', 'EACCES: permission denied', 'cannot create directory']) {
    const hint = friendlyAuthError(raw);
    assert.match(hint, /工作目录不可写.*写权限|写权限.*工作目录不可写|本机.*工作目录不可写/, `${raw} 要提示本机目录权限`);
    assert.notEqual(hint, denied, `${raw} 不能套用「设备未被允许」那句`);
    assert.doesNotMatch(hint, DENIED_ACTION, `${raw} 不该把人支去控制台查名额`);
  }
  assert.match(loginErrorHint('permission denied'), /工作目录不可写/, '枚举入口也走同一句');
});

test('原有 denied 分类不变：仍说设备未被允许接入、去控制台查', () => {
  for (const raw of ['denied', 'login denied by admin', 'DENIED']) {
    const hint = friendlyAuthError(raw);
    assert.match(hint, /未被允许接入/, `${raw} 保持原分类`);
    assert.match(hint, DENIED_ACTION, `${raw} 保持原动作`);
  }
  assert.match(loginErrorHint('denied'), /未被允许接入/, '枚举 denied 不变');
  assert.notEqual(friendlyAuthError('denied'), friendlyAuthError('permission denied'));
});

test('原有 quota / expired / invalid / failed 分类不变', () => {
  assert.match(friendlyAuthError('client count limit reached for this plan'), /名额|一台设备/);
  assert.match(loginErrorHint('quota_exceeded'), /名额|一台设备/);
  assert.match(friendlyAuthError('login expired'), /过期/);
  assert.match(loginErrorHint('expired'), /过期/);
  assert.match(friendlyAuthError('invalid authtoken'), /重新复制|无效/);
  assert.match(loginErrorHint('invalid'), /重新复制|无效/);
  assert.match(loginErrorHint('failed'), /登录失败/);
  assert.equal(friendlyAuthError('something unknown'), '', '认不出仍返回空串交给调用方');
  assert.equal(loginErrorHint('something unknown'), '登录失败：something unknown', '枚举兜底原样带出');
});

test('变异证明：把 permission denied 分支还原成 denied，守卫必须转红', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'login-error.cjs'), 'utf8');
  assert.match(source, /return HINTS\.workdir;/, '本机目录提示要在分类表里');
  const atWorkdir = source.indexOf('return HINTS.workdir;');
  const atDenied = source.indexOf('return HINTS.denied;');
  assert.ok(atWorkdir > 0 && atWorkdir < atDenied, '本机目录分支必须排在通用 denied 之前');
  const mutated = source.replace(/if \(\/permission denied[^\n]*HINTS\.workdir;/, '');
  assert.doesNotMatch(mutated, /return HINTS\.workdir;/, '抹掉该分支后守卫必须转红');
});
