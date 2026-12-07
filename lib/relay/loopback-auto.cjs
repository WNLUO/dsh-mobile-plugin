// 2026-12-07：browser-disabled（宿主禁止浏览器访问）也算有效判据，不能每轮清成没证据。
// 2026-11-29：开机/局域网就绪后的轻量回环自动体检调度，探测与落盘都由注入完成。
// 只决定「什么时候探」：不 require、不读写文件，端口与隧道一概不碰。
// 探测失败就是没证据：unknown、空结果、异常一律清掉旧判据，不凭一次超时判端口被占。
'use strict';

function createAutoLoopbackProbe({
  probe,
  apply,
  status,
  warn = () => {},
  intervalMs = 30000,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
}) {
  let started = false;
  let inFlight = false;
  let timer = null;
  let lanKey = null;

  function schedule() {
    timer = setTimer(() => {
      if (!started) return; // stop 之后不再排下一次
      tick();
      schedule();
    }, intervalMs);
  }

  async function tick() {
    if (!started) return;
    const snapshot = status() || {};
    const lan = snapshot.lan || {};
    if (lan.state !== 'listening') return;
    const port = lan.port;
    // 端口只从快照读，绝不在这里改写或保存。
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
    if (inFlight) return;
    inFlight = true;
    try {
      let verdict;
      try {
        verdict = await probe(port);
      } catch (err) {
        warn(`回环自动探测异常：${err && err.message ? err.message : String(err)}`);
        apply(null);
        return;
      }
      // 明确的 ok / blocked / browser-disabled 都算证据，其余（含 unknown / null）清掉旧证据。
      apply(verdict && (verdict.state === 'ok' || verdict.state === 'blocked' || verdict.state === 'browser-disabled') ? verdict : null);
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (started) return; // 幂等：不重复起定时器
    started = true;
    tick();
    schedule();
  }

  function stop() {
    started = false; // 幂等
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function onLan(lan) {
    if (!started) return;
    const key = (lan && lan.state) + ':' + (lan && lan.port);
    if (key === lanKey) return; // 首次键为 null，所以首次 onLan 一定放行一次
    lanKey = key;
    tick();
  }

  return { start, stop, onLan };
}

module.exports = { createAutoLoopbackProbe };
