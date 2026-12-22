'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {setImmediate: settle} = require('node:timers/promises');
const {createLiveTail} = require('../lib/host/codex-live-tail.cjs');

test('only a delta for the selected device, peer and chat can keep or wake device-only focus', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000});
  const read = async () => ({data:[{id:'turn',status:'completed'}]});
  let peer=read;
  const calls=[];
  const reader={visibleDesktopThread:async(_,id)=>{calls.push(id);return {};},
    readDesktopDialogue:async()=>({events:[{type:'user/message',data:{id:'["turn","u"]'},seq:1}]})};
  const tail=createLiveTail({current:()=>peer,reader,intervalMs:10,leaseMs:60});
  const signal=new AbortController().signal;
  const tick=async ms=>{t.mock.timers.tick(ms);await settle();};
  try {
    tail.device('phone',signal,()=>true);
    assert.equal(tail.renew('phone','chat'),false); // no prior selection
    tail.focus('phone','chat');
    await tick(0);
    await tick(45);
    assert.equal(tail.renew('phone','chat'),true);
    await tick(30); // beyond original expiry, still reading
    assert.equal(tail.status().activeThreads,1);
    const before=calls.length;
    await tick(60); // run notices expiry and parks
    assert.equal(tail.status().activeThreads,0);
    assert.equal(tail.renew('other','chat'),false);
    assert.equal(tail.renew('phone','other'),false);
    peer=async()=>({});
    assert.equal(tail.renew('phone','chat'),false);
    peer=read;
    await tick(20);
    assert.equal(calls.length,before);
    assert.equal(tail.renew('phone','chat'),true);
    await tick(0);
    assert.deepEqual(calls.slice(before),['chat']); // scheduler actually woke
    tail.focus('phone','next');
    assert.equal(tail.renew('phone','chat'),false);
    assert.equal(tail.renew('phone','next'),true);
  } finally {tail.dispose();}
  assert.equal(tail.renew('phone','next'),false);
});
