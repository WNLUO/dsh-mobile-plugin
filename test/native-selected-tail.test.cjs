'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {setTimeout:delay}=require('node:timers/promises');
const {createLiveTail}=require('../lib/host/codex-live-tail.cjs');
const reader=require('../lib/host/codex-read-model.cjs');
test('a long open thread survives an unrelated cache read and a gap over eight turns',async()=>{
  const id='foreground',device='sample',ac=new AbortController();
  let count=10;const inputs=new Set(),received=[];
  const peer=async(method,p)=>{
    if(method==='thread/list'){inputs.add(p.includedThreadIds[0]);return {data:[{id}]};}
    assert.equal(method,'thread/turns/list');inputs.add(p.threadId);
    const all=Array.from({length:count},(_,i)=>({id:'t'+i,status:'completed',items:[
      {type:'userMessage',id:'u',content:[{type:'text',text:'user'}]},
      {type:'agentMessage',id:'a',text:'assistant',phase:'final_answer'}]}));
    if(p.sortDirection==='desc')all.reverse();
    const from=Number(p.cursor||0),end=from+p.limit;
    return {data:all.slice(from,end),nextCursor:end<count?String(end):null,itemsRevision:String(count)};
  };
  const tail=createLiveTail({current:()=>peer,reader,intervalMs:25});
  async function ready(n) {
    for(let i=0;i<100 && received.length<n;i++)await delay(10);
    assert.equal(received.length,n);
  }
  try {
    let cursor=0;
    tail.session(id,ac.signal,(_,head,events)=>{
      const rows=events.filter(e=>e.seq>cursor);
      assert.deepEqual(rows.map(e=>e.seq),Array.from({length:head-cursor},(_,i)=>cursor+i+1));
      cursor=head;received.push(head);return true;
    },device);
    await ready(1);assert.equal(cursor,20);
    tail.focus(device,'background');count+=12;
    await ready(2);assert.equal(cursor,44);
    assert.deepEqual([...inputs],[id]);assert.equal(tail.status().windowRepairs,2);
  } finally {ac.abort();tail.dispose();}
});