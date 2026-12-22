'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDesktopDelivery, deliveryError } = require('../lib/host/codex-delivery.cjs');

test('restart deduplicates a positive receipt and rechecks visibility', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const peer = {}, q = { sessionId: 'fixture', clientMessageId: 'sample', content: [{ type: 'text', text: 'example' }] };
  let visible = true, writes = 0;
  const host = () => createDesktopDelivery({ directory, current: () => peer,
    authorize: async () => { if (!visible) throw Object.assign(new Error(), { code: 'session-not-found' }); },
    submit: async () => { writes++; return { disposition: 'queued', queueItemId: 'sample-queue' }; } });
  const first = await host().send(q);
  assert.equal(first.disposition, 'queued');
  assert.deepEqual(await host().send(q), first);
  assert.equal((await host().status('fixture', 'sample')).delivered, true);
  visible = false;
  await assert.rejects(host().status('fixture', 'sample'), { code: 'session-not-found' });
  assert.equal(writes, 1);
});

test('ambiguous submission never authorizes another mutation', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const peer = {}, q = { sessionId: 'fixture', clientMessageId: 'sample', content: [{ type: 'text', text: 'sample' }] };
  let writes = 0;
  const host = () => createDesktopDelivery({ directory, current: () => peer, authorize: async () => ({}),
    submit: async () => { writes++; throw new Error('connection closed'); } });
  await assert.rejects(host().send(q), { code: 'delivery-unknown' });
  await assert.rejects(host().send(q), { code: 'delivery-unknown' });
  assert.equal(writes, 1);
});

test('native probe ignores local bubbles; legacy attempts require native evidence across reconnects', async t => {
  const { DESKTOP_DELIVERY } = require('../lib/host/codex-delivery.cjs');
  const { handleSessionDelivery } = require('../lib/mobile/session-delivery.js');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let legacy = false, evidence = null, writes = 0, journalReads = 0;
  const peer = {}, q = { sessionId: 'fixture', clientMessageId: 'sample', content: [{ type: 'text', text: 'sample' }] };
  const connect = () => createDesktopDelivery({ directory, current: () => peer, authorize: async () => ({}),
    legacyAccepted: () => legacy, reconcile: async () => evidence, submit: async () => { writes++; } });
  async function probe() {
    const ctx = { [DESKTOP_DELIVERY]: connect(), apiProxy: { sessions: { history: async () => {
      journalReads++;
      return { result: { ok: true, value: { events: [{ type: 'user/message', seq: 100,
        data: { role: 'user', id: 'bubble', clientMessageId: 'sample', content: q.content } }] } } };
    } } } };
    let status, body;
    await handleSessionDelivery(ctx, { url: '/session/delivery?sessionId=fixture&clientMessageId=sample' },
      { writeHead(s) { status = s; }, end(s) { body = JSON.parse(s); } });
    return { status, body };
  }
  assert.deepEqual(await probe(), { status: 200, body: { ok: true, delivered: false } });
  legacy = true;
  const pending = await probe();
  assert.equal(pending.status, 503);
  assert.equal(pending.body.error.code, 'delivery-unknown');
  await assert.rejects(connect().send(q), { code: 'delivery-unknown' });
  legacy = false;
  await assert.rejects(connect().send(q), { code: 'delivery-unknown' });
  evidence = { disposition: 'observed', turnId: 'fixture-turn' };
  assert.deepEqual(await probe(), { status: 200, body: { ok: true, delivered: true, ...evidence } });
  assert.equal(writes, 0);
  assert.equal(journalReads, 0);
});

test('pending probe is retryable, unlike explicit ownership conflict or unsupported input', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const peer = {}, q = { sessionId: 'fixture', clientMessageId: 'sample', content: [{ type: 'text', text: 'example' }] };
  let start, finish;
  const started = new Promise(r => { start = r; });
  const result = new Promise(r => { finish = r; });
  const host = createDesktopDelivery({ directory, current: () => peer, authorize: async () => ({}),
    submit: () => { start(); return result; } });
  const pending = host.send(q);
  await started;
  try {
    await assert.rejects(host.status(q.sessionId, q.clientMessageId), e =>
      e.code === 'delivery-unknown' && deliveryError(e).status === 503);
    await assert.rejects(host.send({ ...q, content: [{ type: 'text', text: 'changed' }] }), e =>
      e.code === 'delivery-id-conflict' && deliveryError(e).status === 409);
  } finally {
    finish({ disposition: 'started', turnId: 'fixture-turn' });
    await pending;
  }
  assert.equal(deliveryError({ code: 'owner-conflict', ambiguous: false }).status, 409);
  assert.equal(deliveryError({ code: 'unsupported', ambiguous: false }).status, 400);
});
