'use strict';
const assert=require('node:assert/strict'), path=require('node:path'), {EventEmitter}=require('node:events');
const lib=path.join(__dirname,'../lib');
const {NATIVE_AUTHORITY,READ_COLD}=require(path.join(lib,'host/codex-read-model.cjs'));
const {SERVICE,networkPublisher,needsBodyOrigin}=require(path.join(lib,'host/codex-mirror-scope.cjs'));
const {handleMessages,buildMessagesSnapshot}=require(path.join(lib,'mobile/session-snapshot.js'));
const {buildMirrorWarmSnapshots}=require(path.join(lib,'mobile/session-mirror.js'));
const {sessionMessageHead}=require(path.join(lib,'mobile/session-head.js'));
const sid='selected', mockDir='not-a-device', stats={journal:0,reads:0};
const event=(i)=>{const m={id:JSON.stringify(['t'+Math.ceil(i/2),'i'+i]),role:i%2?'user':'assistant',
  content:[{type:'text',text:'fixture '+i}]};
  return {seq:i,time:1000+i,type:i%2?'user/message':'assistant/message',data:i%2?m:{message:m}};};
const bad={...event(1),seq:449};
const oldJournal=async()=>{++stats.journal;return {result:{ok:true,value:{events:[bad],hasMore:false}}};};
const rows=[1,2,3,4].map(event);
const ctx={[NATIVE_AUTHORITY]:true,apiProxy:{sessions:{history:oldJournal}},
  [READ_COLD]:async (q)=>{++stats.reads;assert.equal(q.sessionId,sid);return {events:rows.slice(-q.maxMessages),hasMore:q.maxMessages<rows.length};}};
const services={pcAgentPreset:'codex-desktop',currentContext:ctx};
const publisher=networkPublisher(services);
const root={get:name=>name===SERVICE?publisher:undefined,apiProxy:{sessions:{history:oldJournal}}};
async function detail(query) {
  const res=new EventEmitter();let body;
  res.writeHead=x=>assert.equal(x,200);res.end=s=>{body=JSON.parse(s)};
  await handleMessages(ctx,{url:'/api/mobile/v1/session/messages?sessionId=selected&'+query,headers:{}},res);
  return body;
}
require('node:test')('scoped native mirror and origin agree after an old high watermark',async()=>{
  const env={DSH_DESKTOP_PLUGIN_HOST:'1',DSH_DESKTOP_HOME:mockDir};
  for(const q of ['limit=200','afterSeq=449','thin=1','beforeSeq=4']){
    assert.equal(needsBodyOrigin({path:'/api/mobile/v1/session/messages?sessionId=selected&'+q},env),true);
  }
  assert.equal(needsBodyOrigin({path:'/api/mobile/v1/sessions'},env),false);
  assert.equal(needsBodyOrigin({path:'/api/mobile/v1/session/messages'},{}),false);
  assert.deepEqual(await sessionMessageHead(ctx,sid),{known:false,seq:0});
  const summaries=[{sessionId:sid,updatedAt:7},{sessionId:'not-viewed',updatedAt:8}];
  assert.equal((await buildMirrorWarmSnapshots(root,summaries,sid))[sid],undefined);
  assert.equal(stats.reads,0);assert.equal(stats.journal,0);
  const first=await detail('limit=200');assert.equal(first.items.length,4);
  const same=await buildMessagesSnapshot(root,sid,200);
  assert.deepEqual(same.items.map(x=>[x.id,x.role,x.seq,x.text]),first.items.map(x=>[x.id,x.role,x.seq,x.text]));
  const warm=await buildMirrorWarmSnapshots(root,summaries,sid,{limit:200});
  assert.equal(warm[sid].items.length,4);assert.equal(warm['not-viewed'],undefined);
  assert.equal((await detail('afterSeq=449')).resyncRequired,true);
  rows.push(event(5),event(6)); // no summary timestamp change, no host journal writes
  const newer=await buildMirrorWarmSnapshots(root,summaries,sid,{limit:200,ignoreAge:true});
  assert.equal(newer[sid].items.length,6);assert.equal(newer[sid].lastSeq,6);
  const delta=await detail('afterSeq=4');assert.deepEqual(newer[sid].items.slice(-2).map(m=>m.id),delta.items.map(m=>m.id));
  services.currentContext={};assert.equal((await buildMessagesSnapshot(root,sid)).ok,false);
  assert.equal(stats.journal,0); // no ghost even after a generation change
  console.log('PASS selected root mirrors match HTTP stable IDs/seq/rows 4 -> 6; old head goes to origin; cold threads not scanned; stale journal reads=0');
});
