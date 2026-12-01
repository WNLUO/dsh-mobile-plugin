// 2026-12-01：占用进程诊断守卫——只给 blocked 补人名、不碰切换判据、查不到不编造。
'use strict';

/**
 * 端口占用诊断（只读）。
 *
 * 钉住三件事：
 *  1. **只认 127.0.0.1 那条 LISTENING**：插件自己绑 0.0.0.0，把那条算进来就报成被自己占。
 *  2. **查不到就不编**：命令失败 / 没有监听 / 进程名读不到都如实回，reason 原样不动。
 *  3. **只补 reason、不进判据**：非 blocked 一次进程都不起；补完仍只多了个 reason 字段。
 */

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  CACHE_TTL_MS,
  parseWindowsListener,
  parseWindowsName,
  parseLsof,
  findPortOwner,
  readPortOwner,
  resetPortOwnerCache,
  enrichLoopback,
} = require('../lib/relay/port-owner.cjs');

/** 假执行器：按 command 回预置 stdout，并记下调用次数。 */
function fakeExec(answers) {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, ...(args || [])].join(' '));
    const answer = answers[command];
    if (!answer) return { code: 1, stdout: '', stderr: '', error: 'NO_COMMAND' };
    if (answer instanceof Error) throw answer;
    return { code: 0, stdout: answer, stderr: '', error: null };
  };
  return { exec, calls };
}

const WIN_NETSTAT = [
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:18787          0.0.0.0:0              LISTENING       1111',
  '  TCP    127.0.0.1:18787         0.0.0.0:0              LISTENING       17400',
  '  TCP    127.0.0.1:18000         0.0.0.0:0              LISTENING       2222',
  '  TCP    127.0.0.1:18787         127.0.0.1:52000        ESTABLISHED     17400',
].join('\n');

test('Windows：只认 127.0.0.1 的 LISTENING，不看 0.0.0.0 和已连接', () => {
  assert.equal(parseWindowsListener(WIN_NETSTAT, 18787), 17400);
  assert.equal(parseWindowsListener(WIN_NETSTAT, 18000), 2222);
  assert.equal(parseWindowsListener(WIN_NETSTAT, 19999), 0);
});

test('Windows：tasklist CSV 第一列是进程名，PID 对不上不认', () => {
  const csv = '"node.exe","17400","Console","1","12,345 K"\r\n"other.exe","2222","Console","1","1,000 K"';
  assert.equal(parseWindowsName(csv, 17400), 'node.exe');
  assert.equal(parseWindowsName(csv, 2222), 'other.exe');
  assert.equal(parseWindowsName(csv, 9999), '');
  assert.equal(parseWindowsName('INFO: No tasks are running which match the specified criteria.', 17400), '');
});

test('Unix：lsof -F pc 取 pid 与进程名', () => {
  assert.deepEqual(parseLsof('p17400\ncnode\np2222\ncsome-proxy\n'), { pid: 17400, name: 'node' });
  assert.equal(parseLsof(''), null);
  assert.equal(parseLsof('csome-proxy\n'), null);
});

test('Windows 全链：netstat 找 PID → tasklist 找名字', async () => {
  const { exec, calls } = fakeExec({
    netstat: WIN_NETSTAT,
    tasklist: '"billion-context.exe","17400","Console","1","88,888 K"',
  });
  assert.deepEqual(await findPortOwner(18787, { platform: 'win32', exec }), { pid: 17400, name: 'billion-context.exe' });
  assert.equal(calls[0], 'netstat -ano -p TCP');
  assert.equal(calls[1], 'tasklist /FI PID eq 17400 /FO CSV /NH');
});

test('进程名查不到时保留 PID，不编造', async () => {
  const { exec } = fakeExec({ netstat: WIN_NETSTAT, tasklist: 'INFO: No tasks are running which match the specified criteria.' });
  assert.deepEqual(await findPortOwner(18787, { platform: 'win32', exec }), { pid: 17400, name: '' });
});

test('Unix 全链：只探 127.0.0.1 的监听者，不把插件自己的 0.0.0.0 算进来', async () => {
  const { exec, calls } = fakeExec({ lsof: 'p17400\ncnode\n' });
  assert.deepEqual(await findPortOwner(18787, { platform: 'darwin', exec }), { pid: 17400, name: 'node' });
  assert.deepEqual(calls, ['lsof -nP -iTCP@127.0.0.1:18787 -sTCP:LISTEN -F pc']);
});

test('命令缺失 / 抛错 / 无监听 / 坏端口都回 null，不抛', async () => {
  assert.equal(await findPortOwner(18787, { platform: 'darwin', exec: fakeExec({}).exec }), null);
  assert.equal(await findPortOwner(18787, { platform: 'darwin', exec: fakeExec({ lsof: new Error('boom') }).exec }), null);
  assert.equal(await findPortOwner(18787, { platform: 'darwin', exec: fakeExec({ lsof: 'p0\n' }).exec }), null);
  assert.equal(await findPortOwner(0, { platform: 'darwin', exec: fakeExec({}).exec }), null);
});

test('短缓存：同一端口几秒内只起一次进程，过期后重查', async () => {
  resetPortOwnerCache();
  const { exec, calls } = fakeExec({ lsof: 'p17400\ncnode\n' });
  let now = 1000;
  const opts = { platform: 'darwin', exec, now: () => now };
  assert.deepEqual(await readPortOwner(18787, opts), { pid: 17400, name: 'node' });
  assert.deepEqual(await readPortOwner(18787, opts), { pid: 17400, name: 'node' });
  assert.equal(calls.length, 1);
  now += CACHE_TTL_MS + 1;
  await readPortOwner(18787, opts);
  assert.equal(calls.length, 2);
  resetPortOwnerCache();
});

const BLOCKED = { state: 'blocked', reason: '回环 health 回的是别的程序，127.0.0.1 端口被抢占' };

test('enrichLoopback：只给 blocked 补占用者，名字与 PID 都在', async () => {
  const out = await enrichLoopback(BLOCKED, 18787, { lookup: async () => ({ pid: 17400, name: 'billion-context.exe' }) });
  assert.equal(out.state, 'blocked');
  assert.match(out.reason, /占用者：billion-context\.exe（PID 17400）/);
  // 原对象没被就地改。
  assert.equal(BLOCKED.reason, '回环 health 回的是别的程序，127.0.0.1 端口被抢占');
});

test('enrichLoopback：查不到名字写 PID，查不到进程原样返回', async () => {
  const pidOnly = await enrichLoopback(BLOCKED, 18787, { lookup: async () => ({ pid: 17400, name: '' }) });
  assert.match(pidOnly.reason, /占用者：PID 17400（查不到进程名）/);
  assert.equal(await enrichLoopback(BLOCKED, 18787, { lookup: async () => null }), BLOCKED);
  assert.equal(await enrichLoopback(BLOCKED, 18787, { lookup: async () => { throw new Error('boom'); } }), BLOCKED);
});

test('enrichLoopback：非 blocked / 坏端口一次查找都不做', async () => {
  let called = 0;
  const lookup = async () => { called += 1; return { pid: 1, name: 'x' }; };
  const ok = { state: 'ok', reason: '' };
  assert.equal(await enrichLoopback(ok, 18787, { lookup }), ok);
  assert.equal(called, 0);
  const unknown = { state: 'unknown', reason: '' };
  assert.equal(await enrichLoopback(unknown, 18787, { lookup }), unknown);
  assert.equal(await enrichLoopback(BLOCKED, 0, { lookup }), BLOCKED);
  assert.equal(called, 0);
});
