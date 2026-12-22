// No sockets or real device: handleMessages receives an already authorized fixture context.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { handleMessages } = require('../lib/mobile/session-snapshot.js');
const { READ_COLD, NATIVE_AUTHORITY } = require('../lib/host/codex-read-model.cjs');

test('a positive cursor alone does not prove that this device loaded the native window', async () => {
  const events = Array.from({length:4}, (_,i) => ({type:'user/message',seq:i+1,time:100+i,
    data:{id:'m'+i,role:'user',content:[{type:'text',text:'fixture '+i}]}}));
  const ctx = { [NATIVE_AUTHORITY]:true, [READ_COLD]:async q => ({
    events:events.slice(-q.maxMessages),hasMore:q.maxMessages<events.length
  }) };
  async function page(device, query, session='thread') {
    const res = new EventEmitter(); let body;
    res.writeHead = code => { res.statusCode=code; };
    res.end = b => { body=JSON.parse(b); };
    await handleMessages(ctx,{url:'/api/mobile/v1/session/messages?sessionId='+session+'&'+query,
      headers:{},__dshRecord:{deviceId:device}},res);
    assert.equal(res.statusCode,200); assert(body.ok);
    return {res,body};
  }
  const delta = (device='A',session) => page(device,'afterSeq=4',session);
  assert((await delta()).body.resyncRequired);
  const preview=await page('A','limit=1');
  assert(preview.body.hasMore && preview.body.items.length===1); preview.res.emit('finish');
  assert((await delta()).body.resyncRequired);
  const aborted=await page('A','limit=200');aborted.res.emit('close');
  assert((await delta()).body.resyncRequired);
  const entry=await page('A','limit=200');
  assert.deepEqual(entry.body.items.map(x=>x.seq),[1,2,3,4]);
  entry.res.emit('finish');
  const normal=await delta(); assert(!normal.body.resyncRequired); assert.deepEqual(normal.body.items,[]);
  assert((await delta('B')).body.resyncRequired); assert((await delta('A','other')).body.resyncRequired);
});
