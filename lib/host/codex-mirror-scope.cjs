'use strict';

// A generation and the ordinary network plugin can be loaded from different
// package directories. Share a bounded read capability, not a process-global
// cache of dialogue or an RPC/HTTP credential.
const AUTH = Symbol.for('dsh-mobile-plugin.codex-desktop.native-authority-v1');
const READ = Symbol.for('dsh-mobile-plugin.codex-desktop.read-cold-dialogue');
const SELECTED = Symbol.for('dsh-mobile-plugin.codex-desktop.mirror-selected-v1');
const SERVICE = 'pcDesktopNativeMirror';
const unavailable = () => Object.assign(new Error('Desktop history not available for this snapshot.'), {code:'host-unavailable'});
const LEASE_MS = 120000, MAX_RECENT = 4;

// Called only after a successful, authorized /messages read. Store IDs and
// deadlines in the originating context, never content or native cursors.
function noteOpen(ctx, id, at=Date.now()) {
  if (ctx?.[AUTH] !== true || typeof id !== 'string' || !id) return;
  let m=ctx[SELECTED];
  if (!m) Object.defineProperty(ctx,SELECTED,{value:m=new Map()});
  m.delete(id);m.set(id,at+LEASE_MS);
  if(m.size>MAX_RECENT)m.delete(m.keys().next().value);
}
function selected(ctx,id) { return !!ctx && (ctx[SELECTED]?.get(id) || 0)>Date.now(); }
async function localRead(ctx,id,limit,signal) {
  const read=ctx?.[AUTH]===true && ctx[READ];
  if(typeof read!=='function')throw unavailable();
  // The reader rechecks visibility against the active native peer before
  // reading. A scope observation is not a substitute for that check.
  const page=await read({sessionId:id,maxMessages:limit},signal);
  if(!page || ctx[AUTH]!==true || !Array.isArray(page.events))throw unavailable();
  return page;
}
function networkPublisher(services) {
  const current=()=>services.pcAgentPreset==='codex-desktop' ? services.currentContext : null;
  return {
    enabled:()=>services.pcAgentPreset==='codex-desktop',
    selected:id=>selected(current(),id),
    async read(id,limit,signal) {
      const ctx=current();
      if(!selected(ctx,id))throw unavailable();
      const page=await localRead(ctx,id,limit,signal);
      if(current()!==ctx || !selected(ctx,id))throw unavailable();
      return page;
    }
  };
}
function sourceFor(ctx) {
  if(ctx?.[AUTH]===true)
    return {selected:id=>selected(ctx,id), read:(id,n,s)=>localRead(ctx,id,n,s)};
  let other;
  try { other=typeof ctx?.get==='function' ? ctx.get(SERVICE) : null; } catch { return null; }
  return other && typeof other.enabled==='function' && other.enabled() ? other : null;
}
// For an online standalone desktop, the source knows the cursor lineage; the
// worker's generic mirror window does not. Prefer the usual origin for body
// GETs only. This does not create an offline reply or change any access checks.
function needsBodyOrigin(info,env) {
  if(env.DSH_DESKTOP_PLUGIN_HOST!=='1' || !env.DSH_DESKTOP_HOME)return false;
  const url=typeof info?.path==='string' ? info.path : '';
  try { return new URL(url,'http://localhost').pathname==='/api/mobile/v1/session/messages'; }
  catch { return false; }
}
module.exports={SERVICE,noteOpen,sourceFor,networkPublisher,needsBodyOrigin};
