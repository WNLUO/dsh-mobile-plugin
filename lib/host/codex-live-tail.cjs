'use strict';

// Monitor only a selected original thread. The native cursor counts dialogue,
// not turns: align the projected suffix with a real detail-response anchor.
const LIVE = Symbol.for('dsh-mobile-plugin.codex-desktop.live-tail-v1');
function createLiveTail({ current, reader, intervalMs = 1800, leaseMs = 60000 }) {
  const sessions = new Set(), byDeviceSession = new Map(), devices = new Map(), focused = new Map(), anchors = new Map();
  const stats={catalogRpc:0,tailRpc:0,windowRepairs:0,changes:0,signals:0,lastReadAt:null,lastChangeAt:null};
  const heads=new Map();
  let timer, busy = false, closed = false;
  function remember(map, key, value) {
    map.delete(key); map.set(key, value);
    if (map.size > 64) map.delete(map.keys().next().value);
  }
  function anchor(id, page) {
    const e = page?.events?.at(-1), key = (e?.data?.message ?? e?.data)?.id;
    if (!closed && current() && (observers().some(w=>selection(w)===id) || [...focused.values()].some(f=>f.id===id && f.peer===current() && f.until>Date.now())) && key && Number.isSafeInteger(e.seq) && e.seq > 0)
      remember(anchors, id, { peer:current(), key, seq:e.seq });
  }
  function focus(device, id) {
    if (!device || !id || closed || !current()) return;
    const previous = byDeviceSession.get(device);
    // A background delta for another chat is not a navigation event.
    // Only a new session stream may replace this device's foreground stream.
    if (previous && selection(previous) && previous.id !== id) return;
    const old = focused.get(device);
    if (!old || old.id !== id || old.peer!==current() || old.until <= Date.now()) {
      if (devices.has(device)) devices.get(device).last = null;
      remember(focused, device, {id, peer:current(), until:Date.now()+leaseMs});
      schedule(0);
    } else old.until = Date.now()+leaseMs;
  }
  // A delta is not navigation. Only the original device and peer may
  // extend (or wake) their last explicit selection.
  function renew(device, id) {
    const f=focused.get(device);
    if (closed || !f || f.id!==id || f.peer!==current()) return false;
    f.until=Date.now()+leaseMs;
    schedule(0);
    return true;
  }
  function selection(w) {
    if (w.signal.aborted || closed || w.peer!==current()) return null;
    if (w.id) return w.id;
    const f = focused.get(w.device);
    return f && f.peer===w.peer && f.until > Date.now() ? f.id : null;
  }
  function watch(id, device, signal, cb, owner) {
    if (!(id || device) || !signal || signal.aborted || closed || !current()) return () => {};
    const w = {id, device, signal, cb, peer:current()};
    function off() {
      sessions.delete(w);
      if (owner && byDeviceSession.get(owner)===w) byDeviceSession.delete(owner);
      if (devices.get(device) === w) devices.delete(device);
      signal.removeEventListener('abort',off);
    }
    w.off = off;
    if (device) { devices.get(device)?.off(); devices.set(device,w); }
    else {
      if (owner) { byDeviceSession.get(owner)?.off(); focus(owner,id); byDeviceSession.set(owner,w); }
      sessions.add(w);
    }
    signal.addEventListener('abort',off,{once:true});
    schedule(0);
    return off;
  }
  const observers = () => [...sessions,...devices.values()];
  function schedule(ms) {
    if (timer || busy || closed || !observers().some(selection)) return;
    timer=setTimeout(run,ms); timer.unref?.();
  }
  async function run() {
    timer=null; busy=true;
    try {
      const groups = new Map();
      for (const w of observers()) {
        const id=selection(w);
        if (id) { if (!groups.has(id)) groups.set(id,[]); groups.get(id).push(w); }
      }
      for (const [id, watchers] of groups) {
        const peer=current();
        const active=w=>selection(w)===id && (w.device ? devices.get(w.device)===w : sessions.has(w));
        const valid=()=>peer && peer===current() && watchers.some(active);
        if (!valid()) continue;
        try {
          stats.catalogRpc++;
          const row=await reader.visibleDesktopThread(peer,id);
          if (!valid() || row.parentThreadId || row.source?.subAgent != null) continue;
          stats.tailRpc++;
          const page=await peer('thread/turns/list',{threadId:id,sortDirection:'desc',limit:8,itemsView:'summary',deferImages:true});
          if (!valid() || !Array.isArray(page?.data)) continue;
          const turns=[...page.data].reverse();
          // Reuse the authoritative dialogue projection, but never follow its
          // historical pagination over RPC. Both responses below are in memory.
          const local=async method=>{
            if (method==='thread/list') return {data:[row]};
            if (method==='thread/turns/list') return {data:turns};
            throw Error('unexpected read');
          };
          const {events}=await reader.readDesktopDialogue(local,{sessionId:id,maxMessages:2000});
          if (!valid() || !events.length) continue;
          const key=e=>(e.data.message??e.data).id;
          const saved=anchors.get(id);
          const pivot=saved?.peer===peer ? events.find(e=>key(e)===saved.key) : null;
          const offset=!page.nextCursor ? 0 : pivot ? saved.seq-pivot.seq : null;
          // Do not signal draft/unfinished assistant items. User input is
          // already persisted and may be signalled during an active turn.
          const complete=new Set(turns.filter(t=>t.status==='completed').map(t=>t.id));
          // A terminal turn can fail or be interrupted *after* its final item
          // was saved. Only accept explicit finals in those turns; the normal
          // reader still owns text/phase/moderation filtering and stable IDs.
          const savedFinals=new Set();
          for (const t of turns) {
            if (t.status!=='interrupted' && t.status!=='failed') continue;
            for (const i of t.items) if (i.type==='agentMessage' && i.phase==='final_answer')
              savedFinals.add(JSON.stringify([t.id,i.id]));
          }
          const isSettled=e=>e.type==='user/message' || savedFinals.has(key(e)) || complete.has(JSON.parse(key(e))[0]);
          const settled=events.filter(isSettled);
          const last=settled.at(-1);
          if (!last) continue;
          let seq=offset===null ? null : offset+last.seq;
          let batch=offset===null ? null : settled.map(e=>({...e,seq:offset+e.seq}));
          if (seq===null && watchers.some(w=>w.id && active(w))) {
            // Cold reconnect, or more than eight turns since our anchor. Never
            // manufacture a cursor or leave a long foreground chat stuck.
            ++stats.windowRepairs;
            const scoped=(method,params,signal)=>{
              if (!valid()) throw Error('subscription ended');
              return peer(method,params,signal);
            };
            const window=await reader.readDesktopDialogue(scoped,{sessionId:id,maxMessages:200});
            if (!valid()) continue;
            const at=window.events.findIndex(e=>key(e)===key(last));
            if (at<0) continue; // the thread changed in flight: use the next pass
            seq=window.events[at].seq;
            const tailTurns=new Set(turns.map(t=>t.id));
            batch=window.events.slice(0,at+1).filter(e=>isSettled(e) || !tailTurns.has(JSON.parse(key(e))[0]));
          }
          stats.lastReadAt=new Date().toISOString();
          const prev=heads.get(id);
          if (prev?.peer===peer && prev.key!==key(last)) { stats.changes++;stats.lastChangeAt=stats.lastReadAt; }
          remember(heads,id,{peer,key:key(last)});
          if (seq!==null) remember(anchors,id,{peer,key:key(last),seq});
          for (const w of watchers) {
            if (!active(w) || !(seq>0)) continue;
            if (w.last?.peer===peer && w.last.id===id && w.last.key===key(last)) continue;
            const sent=await w.cb(id,seq,w.id ? batch : undefined,()=>active(w));
            if (sent!==false) stats.signals++;
            w.last={id,peer,key:key(last)};
          }
        } catch { /* disconnected or not visible: retry only with a live observer */ }
      }
    } finally { busy=false; schedule(intervalMs); }
  }
  return {focus,renew,anchor,session:(id,s,cb,owner)=>watch(id,null,s,cb,owner),device:(d,s,cb)=>watch(null,d,s,cb),
    status(){return {...stats, activeThreads:new Set(observers().map(selection).filter(Boolean)).size,
      observedThreads:[...heads.values()].filter(h=>h.peer===current()).length};},
    dispose(){closed=true;clearTimeout(timer);for(const w of observers()) w.off();focused.clear();anchors.clear();heads.clear();}};
}
module.exports={createLiveTail,LIVE};
