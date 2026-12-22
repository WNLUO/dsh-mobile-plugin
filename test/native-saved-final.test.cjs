'use strict';
// All rows are synthetic. No app-server, device, filesystem data or sockets.
const assert = require('node:assert/strict');
const test = require('node:test');
const reader = require('../lib/host/codex-read-model.cjs');
const { createLiveTail } = require('../lib/host/codex-live-tail.cjs');

for (const repair of [false, true]) test('saved interrupted final' + (repair ? ' after cursor repair' : ' on short page'), async () => {
  const thread = {id: 'synthetic', status: {type: 'notLoaded'}};
  const item = (id, phase) => ({id, type: 'agentMessage', phase, text: id});
  const turns = [{id:'old', status:'completed', itemsView:'summary', items:[item('legacy',null)]},
    {id:'stop', status:'interrupted', itemsView:'summary', items:[
      {id:'q',type:'userMessage',content:[{type:'text',text:'question'}]},item('partial','partial_answer'),item('persisted','final_answer')]},
    {id:'active', status:'inProgress', itemsView:'summary', items:[item('not-settled','final_answer')]}];
  const peer = async (method,p) => {
    if (method === 'thread/list') return {data:[thread]};
    assert.equal(method,'thread/turns/list');
    return p.sortDirection === 'desc' ? {data:turns.slice(repair ? 1 : 0).reverse(),nextCursor:repair?'older':null} : {data:turns};
  };
  const tail = createLiveTail({current:()=>peer, reader});
  const ac = new AbortController();
  let timeout;
  try {
    const [head,events] = await new Promise((ok,no)=>{
      timeout=setTimeout(()=>no(Error('no live-tail callback')),1500);
      tail.session(thread.id,ac.signal,(_,head,events)=>{ok([head,events]);return true;});
    });
    assert.deepEqual(events.map(e=>[e.seq,e.type,JSON.parse((e.data.message??e.data).id)[1]]),
      [[1,'assistant/message','legacy'],[2,'user/message','q'],[3,'assistant/message','persisted']]);
    assert.equal(head,3);
    assert.equal(tail.status().windowRepairs,Number(repair));
  } finally {clearTimeout(timeout);ac.abort();tail.dispose();}
});
