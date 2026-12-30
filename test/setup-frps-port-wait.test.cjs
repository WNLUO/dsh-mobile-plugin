// 2026-12-31：写回结算前新增最终公网 health 复核注入点 finalHealthFn；桩补这一项，并回归最终复核失败/降级提示。
// 本次改动：反馈 9405:27168 —— 补一键写回新生成配置落专属回环入口（127.0.0.2 + 实绑入口端口）与变异证明，既有已有配置地址一概不动。
// 本次改动：反馈 8705:25509 —— 补上传失败归因回归：本机 ssh 发送侧 Permission denied（ssh_packet_write_poll/wsasend/send:）报本机出站被拦，No space left 仍报服务器写不进，Connection refused 仍报连不上。
// 2026-12-27：补「私钥 ACL 过宽只探 1 次就报、文案带 icacls」「收紧参数独立钉 /inheritance:r」「收紧失败落 notice 且不缓存成功」三条回归。
// 本次改动：反馈 7326:22033 —— 补预取与部署并发进 resolveFrpsBytes 的在飞合并回归：只下一次、不校验/删半截包。
// 本次改动：反馈 7280:21887 —— 补 frps 下载混合失败（文件系统错＋证书/DNS/空闲超时）不误附安全软件提示的回归。
// 本次改动：反馈 7237:21741 —— 钉死 sshUpload 走 stdin 上传，不能带 -n；非交互命令才关 stdin。
// 本次改动：frps 下载后的解包改用下载器留下的内存字节，不再读第二遍盘；补「归档下完即被隔离」与「缓存读不出要重下」两条回归。
// 本次改动：反馈 5843 —— 补 frps 不落本机盘、经 ssh stdin 直传的回归：本机部署目录没有 frps、stdin 内容就是解出的字节、上传失败给人话；校验过的归档留作缓存，命中时不下载、坏包才重下。
// 本次改动：反馈 5760:17382 —— 补 frps 下载全源失败按文件系统错补安全软件人话（纯网络错不补）；等链路有进展就续等，链路晚到判成功。
// 本次改动：反馈 5715:17233 —— 补 scp 在 existsSync 之后才 stat 到文件被删的回归：缺失文件给人话，不再直出原始 stat。
// 2026-12-20：反馈 5661:17007 —— 补 prepareFiles 内存解包回归：从校验过的 buffer 解出 frps，系统 tar 零调用。
// 2026-12-20：反馈 5643:16904 —— 补 frps 半截包跨调用续传与身份守卫的回归用例。
// 2026-12-16：一键搭建 frps 那步的公网 7000 端口改为有界轮询，启动命令返回后端口晚几秒 bind 完成不再误判失败。
// 2026-12-16：实例一到 Running 首次 SSH 也改为有界重试探活，sshd 晚几秒就绪不再被 Connection closed 误判失败。
// 2026-12-18：写回等 frp 重启超时不再等于失败（首次启动要整包下载 frpc），超时交给 waitFrpLinked 续等。
// 2026-12-18：frps 安装包下载对齐 frpc 多源回退，官方不通换镜像，sha256 校验保持不动。
// 2026-12-18：反馈 4955/4957/4959 —— 等链路到点的报错要写清「配置已保存、差什么、可直接重试写回」并留原始状态附注。
// 2026-12-18：frps 先等 SSH 就绪再解包，scp 前逐个确认文件还在；被安全软件删掉时给人话，不直出原始 stat 错误。
// 2026-12-18：SSH 等就绪到上限的报错同时提示本机出站 22 可能被拦与换网络/备用端口。
// 2026-12-18：反馈 5082/5113 —— 校验读包先短重试，仍失败给人话；校验值不符仍按坏包报。
// 2026-12-19：反馈 5486:16448 —— 7000 探不通改为并列提示安全组与本机出站被拦，断言跟着需求变更。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');
const zlib = require('node:zlib');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-frps-wait-'));
process.env.DSH_HOME = HOME;
const serverPromise = import('../lib/agent/setup-deploy-server.js');
const FRPS_BYTES = Buffer.from('FAKE-FRPS-BINARY-FROM-MEMORY');

/** 造一个 ustar 头，照 frpc-provision.test.cjs 的同类写法。 */
function tarHeader(name, size, mode = 0o755, type = '0') {
  const buf = Buffer.alloc(512, 0);
  const oct = (off, len, value) => {
    const text = value.toString(8).padStart(len - 1, '0');
    buf.write(text, off, 'ascii');
    buf[off + len - 1] = 0;
  };
  buf.write(name, 0, 'utf8');
  oct(100, 8, mode);
  oct(108, 8, 0);
  oct(116, 8, 0);
  oct(124, 12, size);
  oct(136, 12, 0);
  buf.fill(0x20, 148, 156);
  buf.write(type, 156, 'ascii');
  buf.write('ustar', 257, 'ascii');
  buf[262] = 0;
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

function makeTarGz(entries) {
  const parts = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    parts.push(tarHeader(entry.name, data.length));
    parts.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

/** 编译一份带 prepareFiles 导出的 setup-deploy-server，execFile 已在加载前换成假体。 */
function compileWithPrepareFiles(onExec) {
  const filename = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js');
  const source = fs.readFileSync(filename, 'utf8');
  const calls = [];
  const original = childProcess.execFile;
  childProcess.execFile = (bin, args, _opts, cb) => {
    calls.push(bin);
    if (onExec && onExec(bin, args, cb)) return;
    cb(null, '', '');
  };
  try {
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(`${source}\nmodule.exports.prepareFiles = prepareFiles;\nmodule.exports.resolveFrpsBytes = resolveFrpsBytes;\n`, filename);
    return { exports: mod.exports, calls };
  } finally {
    childProcess.execFile = original;
  }
}

function seedSetup() {
  const dir = path.join(HOME, 'mobile-deploy-frp');
  fs.mkdirSync(dir, { recursive: true });
  // 占位二进制让 prepareFiles 跳过 curl/tar，整个用例不碰公网。
  fs.writeFileSync(path.join(dir, 'frps'), '');
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify({ serverIp: '192.0.2.10' }));
}

/** 编译一份带 sshUpload 导出的 setup-deploy-server；execFile 在加载前就换成假体。 */
function compileWithSshUpload(onExec) {
  const filename = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js');
  const source = fs.readFileSync(filename, 'utf8');
  const original = childProcess.execFile;
  childProcess.execFile = onExec;
  try {
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(`${source}\nmodule.exports.sshUpload = sshUpload;\n`, filename);
    return mod.exports;
  } finally {
    childProcess.execFile = original;
  }
}

function fakeDeps() {
  const commands = [];
  const uploads = [];
  const scpCalls = [];
  return {
    commands,
    uploads,
    scpCalls,
    resolveFrps: async () => FRPS_BYTES,
    uploadFn: async (ip, remotePath, bytes) => { uploads.push({ ip, remotePath, bytes }); return ''; },
    sshFn: async (_ip, command) => {
      commands.push(command);
      if (command === 'id -un') return 'alpine';
      if (command.includes('install.sh')) return 'frps version 0.72.0\n';
      return '';
    },
    scpFn: async (_ip, files) => { scpCalls.push(files); return ''; },
  };
}

test('端口晚几秒才通：前两次失败后第三次成功，stepFrps 不再误判', async () => {
  seedSetup();
  const { stepFrps, waitTcpOpen } = await serverPromise;
  const results = [false, false, true];
  const singleCalls = [];
  const pauses = [];
  // 用假体替掉单次 tcpOpen 与计时，只验证「失败后继续等」这条链。
  const probe = (host, port) => waitTcpOpen(host, port, {
    attempts: 5,
    interval: 1234,
    probe: async (h, p) => { singleCalls.push([h, p]); return results.shift(); },
    pause: async (ms) => { pauses.push(ms); },
  });
  const { sshFn, scpFn, uploadFn, resolveFrps, commands } = fakeDeps();

  const secret = await stepFrps({ sshFn, scpFn, uploadFn, resolveFrps, probe });

  assert.match(secret, /^[0-9a-f]{48}$/);
  assert.equal(singleCalls.length, 3, '失败两次后第三次探到通就该往下走');
  assert.deepEqual(singleCalls.map(([host, port]) => [host, port]), [
    ['192.0.2.10', 7000], ['192.0.2.10', 7000], ['192.0.2.10', 7000],
  ]);
  assert.deepEqual(pauses, [1234, 1234], '成功之后不再多等一轮');
  assert.ok(commands.some((command) => command.includes('install.sh')));
  const state = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(state.frpVersion, '0.72.0');
});

test('端口始终连不通：到重试上限就停，安全组与本机出站 7000 被拦并列提示', async () => {
  seedSetup();
  const { stepFrps, waitTcpOpen } = await serverPromise;
  let singleCalls = 0;
  const pauses = [];
  const probe = (host, port) => waitTcpOpen(host, port, {
    attempts: 3,
    interval: 7,
    probe: async () => { singleCalls += 1; return false; },
    pause: async (ms) => { pauses.push(ms); },
  });
  const { sshFn, scpFn, uploadFn, resolveFrps } = fakeDeps();

  // 需求变更：本机按目的端口拦出站 7000 时服务器侧一切正常，固定提示检查安全组会把排查引错方向。
  await assert.rejects(stepFrps({ sshFn, scpFn, uploadFn, resolveFrps, probe }), (error) => {
    assert.match(error.message, /安全组未放行/, '仍要保留安全组这个可能');
    assert.match(error.message, /本机\/当前网络按目的端口拦截出站 7000/, '并列给出本机出站被拦的可能');
    assert.match(error.message, /换网络/, '给出换网络的动作');
    assert.match(error.message, /bindPort.*443/, '给出换可达端口并重配写回的做法');
    return true;
  });

  assert.equal(singleCalls, 3, '探到上限就收手，不能一直重试');
  assert.equal(pauses.length, 2, '最后一次失败后不再多睡一轮');
});

test('frps 那步接的是有界探活，安全组与本机出站报错语义并列', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  assert.match(source, /async function waitTcpOpen/, '要有有界轮询助手');
  assert.match(source, /安全组未放行，也可能是本机\/当前网络按目的端口拦截出站 7000/, '报错要并列两种可能');
  assert.match(source, /bindPort.*443/, '给出换可达端口的做法');
  assert.doesNotMatch(source, /frps 已启动，但公网 7000 端口连不通，检查安全组/, '不能再只指向安全组');
  assert.doesNotMatch(source, /if \(!await tcpOpen\(ip, FRP_CONTROL_PORT\)\)/, '不能退回单次探测');
});

test('实例刚 Running 时 sshd 未就绪：前两次 Connection closed 后第三次成功，stepFrps 继续', async () => {
  seedSetup();
  const { stepFrps, waitSshReady } = await serverPromise;
  const base = fakeDeps();
  const results = [
    () => { throw new Error('Connection closed by 22'); },
    () => { throw new Error('Connection closed by 22'); },
    () => 'alpine',
  ];
  let calls = 0;
  const pauses = [];
  const sshFn = async (ip, command) => {
    if (command === 'id -un') return results[calls++]();
    return base.sshFn(ip, command);
  };
  const waitSsh = (ip, fn) => waitSshReady(ip, fn, {
    attempts: 5,
    interval: 1234,
    pause: async (ms) => { pauses.push(ms); },
  });
  // 这条只测 SSH 探活：端口探测注入假体探一次就通，别让它真去连 192.0.2.10:7000
  // （CI 上按默认 40×2s 真等，这里只需要放行）。
  let probeCalls = 0;
  const probe = async () => { probeCalls += 1; return true; };

  const secret = await stepFrps({ sshFn, scpFn: base.scpFn, uploadFn: base.uploadFn, resolveFrps: base.resolveFrps, waitSsh, probe });

  assert.match(secret, /^[0-9a-f]{48}$/);
  assert.equal(calls, 3, '前两次失败后第三次探活成功就该往下走');
  assert.deepEqual(pauses, [1234, 1234], '成功之后不再多等一轮');
  assert.equal(probeCalls, 1, 'SSH 就绪后仍要走一次端口探测才往下发 secret');
  assert.ok(base.commands.some((command) => command.includes('install.sh')));
});

test('SSH 始终连不上：到重试上限就停，报「检查安全组/密钥」而不是无限等', async () => {
  seedSetup();
  const { stepFrps, waitSshReady } = await serverPromise;
  const base = fakeDeps();
  let calls = 0;
  const pauses = [];
  const sshFn = async (ip, command) => {
    if (command === 'id -un') { calls += 1; throw new Error('Connection closed by 22'); }
    return base.sshFn(ip, command);
  };
  const waitSsh = (ip, fn) => waitSshReady(ip, fn, {
    attempts: 3,
    interval: 7,
    pause: async (ms) => { pauses.push(ms); },
  });

  const error = await stepFrps({ sshFn, scpFn: base.scpFn, uploadFn: base.uploadFn, resolveFrps: base.resolveFrps, waitSsh }).then(
    () => null,
    (caught) => caught,
  );
  assert.ok(error, 'SSH 没就绪必须失败，不能继续往下走');
  assert.match(error.message, /检查安全组\/密钥/);
  assert.match(error.message, /本机网络拦了出站 22/, '要给本机出站被拦的可能，不能只指向服务器侧');
  assert.match(error.message, /换网络/, '给出换网络重试的动作');
  assert.match(error.message, /备用端口/, '给出备用端口的做法');

  assert.equal(calls, 3, '探到上限就收手，不能一直重试');
  assert.equal(pauses.length, 2, '最后一次失败后不再多睡一轮');
  assert.ok(!base.commands.some((command) => command.includes('install.sh')), 'SSH 没就绪就不该往下装 frps');
});

test('SSH 就绪等待排在解包/准备本机文件之前：等的时候本机还没有要上传的文件', async () => {
  seedSetup();
  const { stepFrps } = await serverPromise;
  const dir = path.join(HOME, 'mobile-deploy-frp');
  const base = fakeDeps();
  // 前面用例可能已经生成过这几个文件，先清掉，才能看出 waitSsh 时它们是否已经被准备。
  for (const name of ['frps.toml', 'frps.init', 'install.sh']) fs.rmSync(path.join(dir, name), { force: true });
  let seenDuringWait = null;
  const sshFn = async (ip, command) => {
    if (command === 'id -un' && seenDuringWait === null) seenDuringWait = fs.readdirSync(dir);
    return base.sshFn(ip, command);
  };
  const secret = await stepFrps({ sshFn, scpFn: base.scpFn, uploadFn: base.uploadFn, resolveFrps: base.resolveFrps, probe: async () => true });

  assert.match(secret, /^[0-9a-f]{48}$/);
  assert.ok(seenDuringWait, '首次 SSH 探活必须发生过');
  assert.ok(!seenDuringWait.includes('frps.toml') && !seenDuringWait.includes('frps.init') && !seenDuringWait.includes('install.sh'),
    '等 SSH 时还没准备本机文件；先解包再等会把文件停留窗口拉长到最多几十秒');
  assert.ok(base.commands.some((command) => command.includes('install.sh')), '就绪后照常装完');
});

test('解包后文件被删：scp 前逐个确认，缺文件给人话而不是原始 stat 错误', async () => {
  seedSetup();
  const { stepFrps } = await serverPromise;
  const dir = path.join(HOME, 'mobile-deploy-frp');
  const base = fakeDeps();
  let scpCalls = 0;
  const sshFn = async (ip, command) => {
    if (command.startsWith('mkdir -p')) {
      // 模拟安全软件在文件落盘后按内容把它删掉，这正是 scp 报 stat local 的来源。
      fs.rmSync(path.join(dir, 'frps.init'), { force: true });
      return '';
    }
    return base.sshFn(ip, command);
  };
  const scpFn = async () => { scpCalls += 1; return ''; };

  await assert.rejects(stepFrps({ sshFn, scpFn, uploadFn: base.uploadFn, resolveFrps: base.resolveFrps, probe: async () => true }), (error) => {
    assert.match(error.message, /frps\.init/, '说清少了哪个文件');
    assert.match(error.message, /安全软件/, '给出多半是安全软件按内容删除的判断');
    assert.match(error.message, /信任\/排除项后重试这一步/, '给出可执行的下一步');
    assert.doesNotMatch(error.message, /stat local|No such file or directory/, '不能再把 scp 的原始错误直出给用户');
    return true;
  });
  assert.equal(scpCalls, 0, '缺文件就不该再交给 scp');
  assert.ok(!base.commands.some((command) => command.includes('install.sh')), '没传上去就不该继续装');
});

test('frps 二进制全程不写本机部署目录，经 ssh stdin 原样上传', async () => {
  const dir = path.join(HOME, 'mobile-deploy-frp');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify({ serverIp: '192.0.2.10' }));
  const { stepFrps } = await serverPromise;

  const writes = [];
  const originalWrite = fs.writeFileSync;
  const originalCopy = fs.copyFileSync;
  fs.writeFileSync = (file, ...rest) => { writes.push(String(file)); return originalWrite.call(fs, file, ...rest); };
  fs.copyFileSync = (src, dest, ...rest) => { writes.push(String(dest)); return originalCopy.call(fs, src, dest, ...rest); };
  const deps = fakeDeps();
  try {
    await stepFrps({
      sshFn: deps.sshFn,
      scpFn: deps.scpFn,
      uploadFn: deps.uploadFn,
      resolveFrps: deps.resolveFrps,
      probe: async () => true,
    });
  } finally {
    fs.writeFileSync = originalWrite;
    fs.copyFileSync = originalCopy;
  }

  assert.deepEqual(writes.filter((file) => path.basename(file) === 'frps'), [],
    '没有任何 writeFileSync/copyFileSync 把 frps 写进本机部署目录');
  assert.equal(fs.existsSync(path.join(dir, 'frps')), false, '部署目录里始终没有 frps 可被安全软件删');
  assert.equal(deps.uploads.length, 1, 'frps 单独走一次上传');
  assert.equal(deps.uploads[0].remotePath, '/tmp/dsh-frp/frps', '写到服务器上的临时安装目录');
  assert.equal(Buffer.compare(deps.uploads[0].bytes, FRPS_BYTES), 0, '上传的就是内存里解出的那份字节');
  assert.equal(deps.scpCalls.length, 1, '小配置文件仍走 scp');
  assert.deepEqual(deps.scpCalls[0].map((file) => path.basename(file)).sort(),
    ['frps.init', 'frps.toml', 'install.sh'], 'scp 只传三份小配置，不再传 frps');
});

test('sshUpload 走 ssh stdin：命令是 cat > 远端路径，stdin 收到的就是解出的字节', async () => {
  const calls = [];
  let fed = null;
  const loaded = compileWithSshUpload((bin, args, opts, cb) => {
    calls.push({ bin, args, opts });
    cb(null, '', '');
    return { stdin: { on() {}, end(bytes) { fed = bytes; } } };
  });
  const bytes = Buffer.from('FRPS-BYTES-VIA-STDIN');
  await loaded.sshUpload('192.0.2.10', '/tmp/dsh-frp/frps', bytes);

  assert.equal(calls.length, 1, '一次 ssh 就够了，不再先落盘再 scp');
  assert.match(String(calls[0].bin), /ssh(\.exe)?$/);
  assert.ok(!calls[0].args.includes('-n'), '上传路径要靠 stdin 传 21MB frps，不能带 -n');
  assert.equal(calls[0].args.at(-1), 'cat > /tmp/dsh-frp/frps', '远端用 cat 把 stdin 写进安装目录');
  assert.ok(Number(calls[0].opts?.timeout) >= 5 * 60_000, '21MB 上行至少给 5 分钟预算');
  assert.equal(Buffer.compare(fed, bytes), 0, 'stdin 里就是内存中那份二进制');
});

/** 让 sshUpload 拿到指定的失败，用来验给人看的文案。 */
async function uploadFailureWith(stderr, { killed = false } = {}) {
  const loaded = compileWithSshUpload((bin, _args, _opts, cb) => {
    const error = new Error('Command failed: ssh -i key alpine@192.0.2.10 cat > /tmp/dsh-frp/frps');
    if (killed) { error.killed = true; error.signal = 'SIGTERM'; }
    cb(error, '', stderr);
    return { stdin: { on() {}, end() {} } };
  });
  try {
    await loaded.sshUpload('192.0.2.10', '/tmp/dsh-frp/frps', Buffer.from('x'));
  } catch (error) {
    return error;
  }
  throw new Error('上传应当失败');
}

test('上传失败分场景给人话：连不上、服务器写不进、超时都不甩原始 errno', async () => {
  const connect = await uploadFailureWith('ssh: connect to host 192.0.2.10 port 22: Connection refused');
  assert.match(connect.message, /连不上服务器 192\.0\.2\.10/, '说清连不上哪台');
  assert.match(connect.message, /安全组放行 22/, '给出服务器侧检查项');
  assert.match(connect.message, /本机网络拦了出站 22/, '给出本机网络这个常见原因');
  assert.match(connect.message, /重试这一步/, '给出可执行的下一步');
  assert.doesNotMatch(connect.message, /Connection refused|ECONNREFUSED/, '原始连接错误不直接甩给用户');

  const write = await uploadFailureWith("sh: can't create /tmp/dsh-frp/frps: Permission denied");
  assert.match(write.message, /服务器上写不进 \/tmp\/dsh-frp\/frps/, '说清服务器哪个路径写不进');
  assert.match(write.message, /\/tmp 可写|磁盘没满/, '给出服务器侧检查项');
  assert.doesNotMatch(write.message, /Permission denied|errno|EACCES/, '不把原始 errno 甩给用户');

  const timeout = await uploadFailureWith('', { killed: true });
  assert.match(timeout.message, /上传 frps 超时/, '超时明确说是上传超时');
  assert.match(timeout.message, /5 分钟/, '写清预算');
  assert.match(timeout.message, /重试/, '给出下一步动作');
});

test('上传失败归因：本机 OpenSSH 发送侧 Permission denied 不误报服务器写不进，连不上与磁盘满各归各', async () => {
  const local = await uploadFailureWith('ssh_packet_write_poll: Connection to 192.0.2.10 port 22: Permission denied\n');
  assert.match(local.message, /本机出站发送被拦/, '本机发送侧被拒要先认出是电脑这头');
  assert.match(local.message, /公司代理|安全软件|代理设置/, '指向本机代理/安全软件这个常见原因');
  assert.match(local.message, /重试这一步/, '给出可执行的下一步');
  assert.doesNotMatch(local.message, /服务器上写不进|\/tmp 可写|磁盘没满/, '不能再把排查引到服务器磁盘');
  assert.doesNotMatch(local.message, /ssh_packet_write_poll|Permission denied/, '原始 errno 不直接甩给用户');

  const wsa = await uploadFailureWith('wsasend: An attempt was made to access a socket in a way forbidden by its access permissions.\n');
  assert.match(wsa.message, /本机出站发送被拦/, 'Windows 的 wsasend 权限错也归本机发送被拦');
  const send = await uploadFailureWith('send: Permission denied\n');
  assert.match(send.message, /本机出站发送被拦/, '行首 send: 的 Permission denied 同样归本机');

  const full = await uploadFailureWith('cat: write error: No space left on device\n');
  assert.match(full.message, /服务器上写不进 \/tmp\/dsh-frp\/frps/, '服务器磁盘满仍说清哪个路径写不进');
  assert.match(full.message, /\/tmp 可写|磁盘没满/, '仍指向服务器侧检查');
  assert.doesNotMatch(full.message, /本机出站/, '服务器磁盘满不能反过来指成本机');

  const refused = await uploadFailureWith('ssh: connect to host 192.0.2.10 port 22: Connection refused\n');
  assert.match(refused.message, /连不上服务器 192\.0\.2\.10/, '连接被拒仍是连不上');
  assert.match(refused.message, /安全组放行 22/, '仍给出服务器侧检查项');
  assert.doesNotMatch(refused.message, /本机出站发送被拦/, '连接被拒不改成本机发送被拦');
});

test('上传失败就停：不再 scp 配置、不跑安装', async () => {
  seedSetup();
  const { stepFrps } = await serverPromise;
  const deps = fakeDeps();
  let scpCalls = 0;
  await assert.rejects(stepFrps({
    sshFn: deps.sshFn,
    scpFn: async () => { scpCalls += 1; return ''; },
    uploadFn: async () => { throw new Error('连不上服务器 192.0.2.10：确认实例在运行'); },
    resolveFrps: deps.resolveFrps,
    probe: async () => true,
  }), /连不上服务器/);
  assert.equal(scpCalls, 0, 'frps 没上传成功就不该再传配置');
  assert.ok(!deps.commands.some((command) => command.includes('install.sh')), '也不该继续装');
});

test('scp 真正 stat 时文件已被删：按缺失文件给人话，不直出 stat；文件都在时保持原样', async () => {
  const dir = path.join(HOME, 'mobile-deploy-frp');
  const { sshFn } = fakeDeps();
  const statError = () => `scp: stat local "${path.join(dir, 'frps.init')}": No such file or directory`;

  // 场景一：existsSync 检查通过之后、scp 真正 stat 之前，文件被安全软件按内容删掉。
  seedSetup();
  const removed = compileWithPrepareFiles((bin, args, cb) => {
    if (!String(bin).includes('scp')) return false;
    fs.rmSync(path.join(dir, 'frps.init'), { force: true });
    cb(new Error('exit 1'), '', statError());
    return true;
  });
  await assert.rejects(removed.exports.stepFrps({ sshFn, resolveFrps: async () => FRPS_BYTES, uploadFn: async () => '', probe: async () => true }), (error) => {
    assert.match(error.message, /frps\.init/, '说清少了哪个文件');
    assert.match(error.message, /mobile-deploy-frp/, '带上实际部署目录，方便去信任/排除项里找');
    assert.match(error.message, /安全软件/, '给出多半是安全软件按内容删除的判断');
    assert.match(error.message, /信任\/排除项后重试这一步/, '给出可执行的下一步');
    assert.doesNotMatch(error.message, /scp: stat local|No such file or directory/, '不能再把 scp 的原始 stat 错误直出给用户');
    return true;
  });

  // 场景二：同样报 stat 失败，但盘上文件都在，说明不是删除窗口，原样透出，不冒充安全软件问题。
  seedSetup();
  const kept = compileWithPrepareFiles((bin, args, cb) => {
    if (!String(bin).includes('scp')) return false;
    cb(new Error('exit 1'), '', statError());
    return true;
  });
  await assert.rejects(kept.exports.stepFrps({ sshFn, resolveFrps: async () => FRPS_BYTES, uploadFn: async () => '', probe: async () => true }), (error) => {
    assert.match(error.message, /scp: stat local/, '文件都在时必须保留原始错误，便于排查真实原因');
    assert.doesNotMatch(error.message, /安全软件/, '不能把别的 stat 原因冒充成安全软件删除');
    return true;
  });
});

test('frps 那步首次 SSH 接的是有界探活，不再单次直连', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  assert.match(source, /async function waitSshReady/, '要有 SSH 有界探活助手');
  assert.match(source, /const who = await waitSsh\(ip, sshFn\)/, '首次 SSH 走有界探活');
  assert.doesNotMatch(source, /const who = await sshFn\(ip, 'id -un'\)/, '不能退回单次 SSH');
  assert.match(source, /检查安全组\/密钥/, '失败报错保留安全组/密钥语义');
});

test('frps 下载整包校验：对得上放行、对不上抛错并删掉坏包', async () => {
  const { verifyArchive } = await serverPromise;
  const crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-sha-'));
  const file = path.join(dir, 'frp.tar.gz');
  const bytes = Buffer.from('REAL-FRPS-ARCHIVE');
  const good = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(file, bytes);
  await assert.doesNotReject(verifyArchive(file, good));
  fs.writeFileSync(file, Buffer.from('TAMPERED'));
  await assert.rejects(verifyArchive(file, good), (error) => {
    assert.match(error.message, /校验失败/);
    assert.doesNotMatch(error.message, /安全软件/, '校验值不符是坏包，不能混成安全软件问题');
    return true;
  });
  assert.equal(fs.existsSync(file), false, '坏包必须当场删掉，不能留给下一轮 tar');
  await assert.rejects(verifyArchive(file, good), /下载的安装包读不出来/, '文件不在也要明确报错');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('校验读包被短暂占用：短重试几次后照常放行', async () => {
  const { verifyArchive } = await serverPromise;
  const bytes = Buffer.from('REAL-FRPS-ARCHIVE');
  const good = crypto.createHash('sha256').update(bytes).digest('hex');
  let reads = 0;
  const pauses = [];
  await assert.doesNotReject(verifyArchive('/tmp/frp.tar.gz', good, {
    interval: 123,
    readFile: () => {
      reads += 1;
      if (reads < 3) throw Object.assign(new Error('UNKNOWN: unknown error, open ...'), { code: 'UNKNOWN' });
      return bytes;
    },
    pause: async (ms) => { pauses.push(ms); },
  }));
  assert.equal(reads, 3, '前两次读失败要继续试，第三次读到了就放行');
  assert.deepEqual(pauses, [123, 123], '只在失败后短暂等待，成功不再多等');
});

test('校验读包始终失败：重试到上限给人话，不直出原始系统错误', async () => {
  const { verifyArchive } = await serverPromise;
  let reads = 0;
  const pauses = [];
  await assert.rejects(verifyArchive('/tmp/frp.tar.gz', 'a'.repeat(64), {
    interval: 321,
    readFile: () => {
      reads += 1;
      throw Object.assign(new Error("UNKNOWN: unknown error, open 'C:\\Users\\me\\frp.tar.gz'"), { code: 'UNKNOWN' });
    },
    pause: async (ms) => { pauses.push(ms); },
  }), (error) => {
    assert.match(error.message, /下载的安装包读不出来/, '说清是包读不出来');
    assert.match(error.message, /安全软件/, '给出多半被安全软件删了或占着的判断');
    assert.match(error.message, /信任\/排除项后重试这一步/, '给出可执行的下一步');
    assert.doesNotMatch(error.message, /UNKNOWN|unknown error|open |EACCES|EPERM/, '不把原始系统错误码甩给用户');
    return true;
  });
  assert.equal(reads, 3, '短重试到上限就停，不无限拖流程');
  assert.deepEqual(pauses, [321, 321], '两次失败后各等一轮，第三次失败直接报');
});

test('frps 安装包下载走 frpc 同一条多源回退，下完直接用下载时校验过的内存字节解包', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  assert.match(source, /require\('\.\.\/frpc\/provision\.cjs'\)/, '校验值来自 provision，不在两处各写一份');
  assert.match(source, /baseUrlsOf\(\)/, '镜像表只认 provision 那一张');
  assert.match(source, /downloadAssetToFile\(/, '复用已有流式下载底座，不另写一套');
  assert.doesNotMatch(source, /exec\('curl'/, 'Windows 上 curl 的吊销检查不再挡路');
  // 2026-12-20：平台包（npm 镜像）这条新来源里也会出现同名的解包调用，顺序只认取字节那一段。
  const inside = source.slice(source.indexOf('async function resolveFrpsBytesOnce'));
  const dl = inside.indexOf('await downloadFrpsArchive(archive,');
  // 归档命中时会先校验一次缓存；这里只认「重新下载之后」那一段。
  const afterDownload = inside.slice(dl);
  const extract = afterDownload.indexOf("extractTarGzEntry(bytes, 'frps')");
  assert.ok(dl >= 0 && extract > 0, '多源下载拿到的字节必须直接进内存解包');
  assert.doesNotMatch(afterDownload, /verifyArchive\(archive, asset\.sha256\)/,
    '下载器已按同一 sha256 校验过，下载后不再读第二遍盘');
  assert.doesNotMatch(source, /exec\('tar'/, '不再让系统 tar 二次打开已校验的安装包');
});

test('下载成功但归档随即被安全软件隔离：仍用内存字节解包并返回 frps', async () => {
  const { FRP_VERSION, ASSETS } = await import('../lib/frpc/provision.cjs');
  const EXPECTED = 'FRPS-AFTER-QUARANTINE';
  const archiveBytes = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frps`, content: EXPECTED }]);
  const asset = { ...ASSETS['linux-x64'], sha256: crypto.createHash('sha256').update(archiveBytes).digest('hex') };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-frps-quarantine-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const archive = path.join(home, 'mobile-deploy-frp', 'frp.tar.gz');
    const loaded = compileWithPrepareFiles();
    const frps = await loaded.exports.resolveFrpsBytes({
      asset,
      fetchImpl: async (url) => {
        if (String(url).includes('registry.npmmirror.com')) return { ok: false, status: 404 };
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => {
            // 字节交给下载器后立刻把归档从盘上摘掉：流式校验仍通过，随后再读盘就是 ENOENT。
            try { fs.rmSync(archive, { force: true }); } catch { /* Windows 上文件被句柄占着，读盘那步会另报错 */ }
            return archiveBytes;
          },
        };
      },
    });

    assert.equal(fs.existsSync(archive), false, '模拟安全软件隔离：下载后归档已不在盘上');
    assert.equal(frps.toString('utf8'), EXPECTED, '仍从下载时的内存字节解出 frps，不因归档消失而终局失败');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('盘上缓存读不出来：按缓存没了重下，不直接失败', async () => {
  const { FRP_VERSION, ASSETS } = await import('../lib/frpc/provision.cjs');
  const EXPECTED = 'FRPS-AFTER-UNREADABLE-CACHE';
  const archiveBytes = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frps`, content: EXPECTED }]);
  const asset = { ...ASSETS['linux-x64'], sha256: crypto.createHash('sha256').update(archiveBytes).digest('hex') };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-frps-locked-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const archive = path.join(home, 'mobile-deploy-frp', 'frp.tar.gz');
  const originalReadFileSync = fs.readFileSync;
  try {
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.writeFileSync(archive, archiveBytes);
    // 归档内容本身是对的，只是被安全软件占着读不出来（EACCES）：缓存这条路径必须放弃重下。
    // 只锁前三次读（正好是 verifyArchive 的短重试上限），重下写回后读盘恢复正常。
    let lockedReads = 3;
    fs.readFileSync = function readFileSync(file, ...args) {
      if (file === archive && lockedReads > 0) {
        lockedReads -= 1;
        throw Object.assign(new Error(`EACCES: permission denied, open '${archive}'`), { code: 'EACCES' });
      }
      return originalReadFileSync.call(fs, file, ...args);
    };
    const loaded = compileWithPrepareFiles();
    const fetched = [];
    const frps = await loaded.exports.resolveFrpsBytes({
      asset,
      fetchImpl: async (url) => {
        fetched.push(String(url));
        if (String(url).includes('registry.npmmirror.com')) return { ok: false, status: 404 };
        return { ok: true, status: 200, arrayBuffer: async () => archiveBytes };
      },
    });

    assert.equal(frps.toString('utf8'), EXPECTED, '缓存读不出来就重下，不报「读取 frps 下载包失败」');
    assert.ok(fetched.some((url) => url.includes('github.com')), '按原有多源下载路径重下');
  } finally {
    fs.readFileSync = originalReadFileSync;
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('resolveFrpsBytes 从校验过的 buffer 内存解出 frps，系统 tar 一次都不调，也不落本机盘', async () => {
  const { FRP_VERSION, ASSETS } = await import('../lib/frpc/provision.cjs');
  const EXPECTED = 'FAKE-FRPS-BINARY-FROM-MEMORY';
  const archive = makeTarGz([
    { name: `frp_${FRP_VERSION}_linux_amd64/frps`, content: EXPECTED },
    { name: `frp_${FRP_VERSION}_linux_amd64/LICENSE`, content: 'not-the-binary' },
  ]);
  const asset = { ...ASSETS['linux-x64'], sha256: crypto.createHash('sha256').update(archive).digest('hex') };

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-frps-mem-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const loaded = compileWithPrepareFiles();
    const frps = await loaded.exports.resolveFrpsBytes({
      asset,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => archive }),
    });

    assert.equal(loaded.calls.includes('tar'), false, '系统 tar 一次都不该被调用');
    assert.equal(frps.toString('utf8'), EXPECTED,
      '拿到的是从 buffer 内存解出的 frps 条目，不是同包里的别的文件');
    assert.equal(fs.existsSync(path.join(home, 'mobile-deploy-frp', 'frps')), false,
      '解出的二进制只留在内存，本机部署目录里没有 frps');
    assert.ok(fs.existsSync(path.join(home, 'mobile-deploy-frp', 'frp.tar.gz')),
      '校验过的归档留着当预取缓存，装完也不删');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('本机已有校验过的归档：直接内存解出，不再触发任何下载', async () => {
  const { FRP_VERSION, ASSETS } = await import('../lib/frpc/provision.cjs');
  const EXPECTED = 'FRPS-FROM-CACHED-ARCHIVE';
  const archiveBytes = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frps`, content: EXPECTED }]);
  const asset = { ...ASSETS['linux-x64'], sha256: crypto.createHash('sha256').update(archiveBytes).digest('hex') };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-frps-cache-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const dir = path.join(home, 'mobile-deploy-frp');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'frp.tar.gz'), archiveBytes);
    const loaded = compileWithPrepareFiles();
    const fetched = [];
    const frps = await loaded.exports.resolveFrpsBytes({
      asset,
      fetchImpl: async (url) => { fetched.push(String(url)); throw new Error('归档已校验，不该再下载'); },
    });

    assert.equal(frps.toString('utf8'), EXPECTED, '从盘上的归档内存解出 frps');
    assert.deepEqual(fetched, [], 'sha256 对得上就一次网络都不发');
    assert.ok(fs.existsSync(path.join(dir, 'frp.tar.gz')), '归档继续留着给下次用');
    assert.equal(fs.existsSync(path.join(dir, 'frps')), false, '仍然不落 frps 二进制');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('归档残缺或 sha256 对不上：丢掉旧包按原路径重下，下完留作缓存', async () => {
  const { FRP_VERSION, ASSETS } = await import('../lib/frpc/provision.cjs');
  const EXPECTED = 'FRPS-AFTER-REDOWNLOAD';
  const archiveBytes = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frps`, content: EXPECTED }]);
  const asset = { ...ASSETS['linux-x64'], sha256: crypto.createHash('sha256').update(archiveBytes).digest('hex') };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-frps-cache-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const dir = path.join(home, 'mobile-deploy-frp');
    fs.mkdirSync(dir, { recursive: true });
    const archive = path.join(dir, 'frp.tar.gz');
    fs.writeFileSync(archive, 'TRUNCATED-ARCHIVE');
    const loaded = compileWithPrepareFiles();
    const fetched = [];
    const frps = await loaded.exports.resolveFrpsBytes({
      asset,
      fetchImpl: async (url) => {
        fetched.push(String(url));
        if (String(url).includes('registry.npmmirror.com')) throw new Error('镜像不通');
        return { ok: true, status: 200, arrayBuffer: async () => archiveBytes };
      },
    });

    assert.equal(frps.toString('utf8'), EXPECTED, '坏归档不能拿来解包，必须重下');
    assert.ok(fetched.some((url) => url.includes('github.com')), '走原有多源下载路径');
    assert.equal(Buffer.compare(fs.readFileSync(archive), archiveBytes), 0, '重下的好包落盘留着');
    assert.equal(fs.existsSync(path.join(dir, 'frps')), false, '仍然不落 frps 二进制');
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('预取与部署同时进 resolveFrpsBytes：在飞合并成一份下载，不互相校验/删半截包', async () => {
  const { FRP_VERSION, ASSETS } = await import('../lib/frpc/provision.cjs');
  const EXPECTED = 'FRPS-CONCURRENT-INFLIGHT';
  const archiveBytes = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frps`, content: EXPECTED }]);
  const asset = { ...ASSETS['linux-x64'], sha256: crypto.createHash('sha256').update(archiveBytes).digest('hex') };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-frps-inflight-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const archive = path.join(home, 'mobile-deploy-frp', 'frp.tar.gz');
  const original = {
    readFileSync: fs.readFileSync,
    openSync: fs.openSync,
    closeSync: fs.closeSync,
    rmSync: fs.rmSync,
  };
  const stats = { fetches: 0, downloads: 0, verifies: 0, writes: 0, deletes: 0, fsErrors: [] };
  const writers = new Set();
  let firstChunkWritten;
  const firstChunkOnDisk = new Promise((resolve) => { firstChunkWritten = resolve; });
  let releaseDownload;
  const releaseGate = new Promise((resolve) => { releaseDownload = resolve; });
  try {
    fs.readFileSync = function readFileSync(file, ...args) {
      if (file === archive) {
        stats.verifies += 1;
        // 模拟 Windows 现场：另一路还在写半截包时，读盘/删除就是 EPERM。
        if (writers.size > 0) {
          const error = Object.assign(new Error(`EPERM: operation not permitted, open '${archive}'`), { code: 'EPERM' });
          stats.fsErrors.push(error.code);
          throw error;
        }
      }
      return original.readFileSync.call(fs, file, ...args);
    };
    fs.openSync = function openSync(file, flags, ...args) {
      if (file === archive && String(flags).includes('w')) {
        stats.writes += 1;
        if (writers.size > 0) {
          const error = Object.assign(new Error(`EPERM: operation not permitted, open '${archive}'`), { code: 'EPERM' });
          stats.fsErrors.push(error.code);
          throw error;
        }
      }
      const fd = original.openSync.call(fs, file, flags, ...args);
      if (file === archive) writers.add(fd);
      return fd;
    };
    fs.closeSync = function closeSync(fd) {
      writers.delete(fd);
      return original.closeSync.call(fs, fd);
    };
    fs.rmSync = function rmSync(file, ...args) {
      // 只在真有文件被删时记账：下载开头的 force rm 对不存在的归档是空操作。
      if (file === archive && original.existsSync(archive)) stats.deletes += 1;
      return original.rmSync.call(fs, file, ...args);
    };

    const loaded = compileWithPrepareFiles();
    const fetchImpl = async (url) => {
      stats.fetches += 1;
      if (String(url).includes('registry.npmmirror.com')) return { ok: false, status: 404 };
      stats.downloads += 1;
      let first = true;
      return {
        ok: true,
        status: 200,
        body: (async function* () {
          yield archiveBytes.subarray(0, 16);
          if (first) {
            first = false;
            // 第一块已落盘：归档存在但只是半截，部署口正好这时进来。
            firstChunkWritten();
            await releaseGate;
          }
          yield archiveBytes.subarray(16);
        })(),
      };
    };

    // 后台预取与部署第 5 步并发进入同一个 resolveFrpsBytes。
    const prefetch = loaded.exports.resolveFrpsBytes({ asset, fetchImpl });
    await firstChunkOnDisk;
    const deploy = loaded.exports.resolveFrpsBytes({ asset, fetchImpl });
    const settled = Promise.allSettled([prefetch, deploy]);
    // 给第二路足够时间走完「校验短重试→重下」，有竞态就必然撞上正在写的第一路。
    await new Promise((resolve) => setTimeout(resolve, 450));
    releaseDownload();
    const [fromPrefetch, fromDeploy] = await settled;

    assert.equal(stats.fetches, 2, '只走一遍平台包探源 + 一遍归档下载');
    assert.equal(stats.downloads, 1, '底层只下载一次');
    assert.equal(stats.writes, 1, '归档只写一次');
    assert.equal(stats.verifies, 0, '没有第二路去校验正在写的半截包');
    assert.equal(stats.deletes, 0, '没有删掉正在写的半截包');
    assert.deepEqual(stats.fsErrors, [], '没有 EPERM/占用错误');
    assert.equal(fromPrefetch.status, 'fulfilled', String(fromPrefetch.reason?.message || fromPrefetch.reason));
    assert.equal(fromDeploy.status, 'fulfilled', String(fromDeploy.reason?.message || fromDeploy.reason));
    assert.equal(fromPrefetch.value, fromDeploy.value, '两路拿到同一份 frps 字节');
    assert.equal(fromDeploy.value.toString('utf8'), EXPECTED);
    assert.equal(Buffer.compare(original.readFileSync(archive), archiveBytes), 0, '落盘归档完整');
  } finally {
    releaseDownload();
    fs.readFileSync = original.readFileSync;
    fs.openSync = original.openSync;
    fs.closeSync = original.closeSync;
    fs.rmSync = original.rmSync;
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('frps 安装包官方源不通时自动换镜像，仍按同一份 sha256 校验', async () => {
  const { downloadFrpsArchive } = await serverPromise;
  const { MIRROR_BASE_URLS } = await import('../lib/frpc/provision.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-download-'));
  const archive = path.join(dir, 'frp.tar.gz');
  const bytes = Buffer.from('FRPS-ARCHIVE-BYTES');
  const asset = { file: 'x.tar.gz', sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  const tried = [];
  const fetchImpl = async (url) => {
    tried.push(url);
    if (tried.length === 1) throw Object.assign(new Error('fetch failed'), { cause: new Error('connect ETIMEDOUT') });
    return { ok: true, status: 200, arrayBuffer: async () => bytes };
  };

  await downloadFrpsArchive(archive, { fetchImpl, asset });

  assert.equal(fs.readFileSync(archive, 'utf8'), 'FRPS-ARCHIVE-BYTES');
  assert.equal(tried.length, 2, '首源不通就该换第二条镜像，不用试便停');
  assert.match(tried[0], /github\.com/);
  assert.equal(tried[1], `${MIRROR_BASE_URLS[0]}/x.tar.gz`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('frps 安装包所有源都坏：逐源尝试后报错，坏字节不落盘', async () => {
  const { downloadFrpsArchive } = await serverPromise;
  const { baseUrlsOf } = await import('../lib/frpc/provision.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-download-'));
  const archive = path.join(dir, 'frp.tar.gz');
  const asset = { file: 'x.tar.gz', sha256: 'f'.repeat(64) };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('BAD-BYTES') };
  };

  await assert.rejects(downloadFrpsArchive(archive, { fetchImpl, asset }), /个源均失败/);
  assert.equal(calls, baseUrlsOf().length, '每条源都要给一次机会');
  assert.equal(fs.existsSync(archive), false, '校验不符的字节必须当场删掉');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('frps 安装包全源都是文件系统错：保留逐源原文，再补安全软件排除项的人话', async () => {
  const { downloadFrpsArchive } = await serverPromise;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-download-'));
  const archive = path.join(dir, 'frp.tar.gz');
  const asset = { file: 'x.tar.gz', sha256: 'f'.repeat(64) };
  const fetchImpl = async () => {
    throw Object.assign(new Error(`EACCES: permission denied, open '${archive}'`), { code: 'EACCES' });
  };

  await assert.rejects(downloadFrpsArchive(archive, { fetchImpl, asset }), (error) => {
    assert.match(error.message, /EACCES: permission denied/, '原始逐源文本要留着');
    assert.match(error.message, /个源均失败/, '仍说清试过几条源');
    assert.match(error.message, /安全软件把下载的包判成可疑文件删了或拦着/, '文件系统错要指向安全软件');
    assert.match(error.message, /加进信任\/排除项后重试这一步/, '给出可照做的下一步');
    return true;
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('frps 安装包全源都是网络错：不拿安全软件当原因', async () => {
  const { downloadFrpsArchive } = await serverPromise;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-download-'));
  const archive = path.join(dir, 'frp.tar.gz');
  const asset = { file: 'x.tar.gz', sha256: 'f'.repeat(64) };
  const fetchImpl = async () => {
    throw new TypeError('fetch failed', { cause: new Error('connect ETIMEDOUT 140.82.112.3:443') });
  };

  await assert.rejects(downloadFrpsArchive(archive, { fetchImpl, asset }), (error) => {
    assert.match(error.message, /ETIMEDOUT/, '网络错原因照旧透出');
    assert.doesNotMatch(error.message, /安全软件/, '纯网络错不冒充成杀软拦截');
    return true;
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('frps 安装包混合失败（文件系统错＋证书/DNS/空闲超时）：不把整条失败甩给安全软件', async () => {
  const { downloadFrpsArchive } = await serverPromise;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-download-'));
  const archive = path.join(dir, 'frp.tar.gz');
  const asset = { file: 'x.tar.gz', sha256: 'f'.repeat(64) };
  const causes = [
    Object.assign(new Error(`EPERM: operation not permitted, open '${archive}'`), { code: 'EPERM' }),
    new TypeError('fetch failed', { cause: new Error('unable to verify the first certificate') }),
    new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND ghfast.top') }),
    new Error('本源 120 秒内没下完（本机时限，不是连不上）'),
  ];
  let calls = 0;
  const fetchImpl = async () => {
    throw causes[calls++];
  };

  await assert.rejects(downloadFrpsArchive(archive, { fetchImpl, asset }), (error) => {
    assert.match(error.message, /4 个源均失败/);
    assert.match(error.message, /EPERM: operation not permitted/, '文件系统错原文留着');
    assert.match(error.message, /unable to verify the first certificate/, '证书错原文留着');
    assert.match(error.message, /ENOTFOUND ghfast\.top/, 'DNS 错原文留着');
    assert.match(error.message, /本源 120 秒内没下完/, '空闲超时原文留着');
    assert.doesNotMatch(error.message, /安全软件/, '混合失败不误附安全软件归因');
    return true;
  });
  assert.equal(calls, 4, '每条源都要给一次机会');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('frps 半截包跨调用续传：meta 身份一致时首源就带 Range', async () => {
  const { downloadFrpsArchive } = await serverPromise;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-resume-'));
  const archive = path.join(dir, 'frp.tar.gz');
  const partial = Buffer.from('FRPS-PARTIAL-');
  const tail = Buffer.from('REST');
  const bytes = Buffer.concat([partial, tail]);
  const asset = { file: 'x.tar.gz', sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  fs.writeFileSync(archive, partial);
  fs.writeFileSync(`${archive}.meta`, JSON.stringify({ identity: `${asset.file}:${asset.sha256}` }));
  const inits = [];
  const fetchImpl = async (_url, init) => {
    inits.push(init);
    return {
      ok: true,
      status: 206,
      headers: {
        get: (name) => String(name).toLowerCase() === 'content-range'
          ? `bytes ${partial.length}-${bytes.length - 1}/${bytes.length}` : '',
      },
      body: (async function* () { yield tail; })(),
    };
  };

  await downloadFrpsArchive(archive, { fetchImpl, asset });

  assert.equal(inits[0].headers.Range, `bytes=${partial.length}-`, '首源就带 Range，不再白下已有字节');
  assert.equal(fs.readFileSync(archive, 'utf8'), bytes.toString('utf8'), '断点前后拼成完整包');
  assert.equal(fs.existsSync(`${archive}.meta`), false, '下完摘掉标记');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('frps 换版本后旧半截不作数：meta 身份不符就删包，首源不带头 Range', async () => {
  const { downloadFrpsArchive } = await serverPromise;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frps-resume-'));
  const archive = path.join(dir, 'frp.tar.gz');
  fs.writeFileSync(archive, 'OLD-VERSION-PARTIAL');
  fs.writeFileSync(`${archive}.meta`, JSON.stringify({ identity: `old.tar.gz:${'a'.repeat(64)}` }));
  const bytes = Buffer.from('NEW-FULL-ARCHIVE');
  const asset = { file: 'new.tar.gz', sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  const inits = [];
  const existedAtFetch = [];
  const fetchImpl = async (_url, init) => {
    inits.push(init);
    existedAtFetch.push(fs.existsSync(archive));
    return { ok: true, status: 200, arrayBuffer: async () => bytes };
  };

  await downloadFrpsArchive(archive, { fetchImpl, asset });

  assert.equal(inits[0].headers, undefined, '身份不符不能带 Range，从头下');
  assert.equal(existedAtFetch[0], false, '旧半截在发请求前就被删掉');
  assert.equal(fs.readFileSync(archive, 'utf8'), 'NEW-FULL-ARCHIVE', '新版本字节完整落盘');
  fs.rmSync(dir, { recursive: true, force: true });
});

function seedWriteback(config = '') {
  const dir = path.join(HOME, 'mobile-deploy-frp');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'frp-token'), `${'a'.repeat(48)}\n`);
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify({ serverIp: '192.0.2.10' }));
  // 同一 HOME 里每次写回前清掉上一轮生成的 frpc.toml；已有用户的手工配置要原样带进写回。
  fs.rmSync(path.join(dir, 'frpc.toml'), { force: true });
  if (config) fs.writeFileSync(path.join(dir, 'frpc.toml'), config);
}

function timeoutError() {
  return Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
}

test('写回新生成配置落专属回环入口：127.0.0.2 + 控制面实绑入口端口，remotePort 不动', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  const posted = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/relay/status')) {
      return { ok: true, status: 200, json: async () => ({ enabled: true, lan: { ingressPort: 58015 } }) };
    }
    if (init?.method === 'POST') {
      posted.push(JSON.parse(init.body).config);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw new Error(`不该请求 ${url}`);
  };
  await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async () => ({ remote: '192.0.2.10:51887', health: { apiVersion: '1.2.3' } }),
    waitHealthFn: async () => { throw new Error('状态口已给出 health'); },
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  });
  assert.equal(posted.length, 1);
  assert.match(posted[0], /localIP = "127\.0\.0\.2"/, '绕开 127.0.0.1 上更具体的回环抢占');
  assert.match(posted[0], /localPort = 58015/, '落点取专属回环入口的实绑端口');
  assert.match(posted[0], /remotePort = 51887/, '公网侧端口口径不变');
  const saved = fs.readFileSync(path.join(HOME, 'mobile-deploy-frp', 'frpc.toml'), 'utf8');
  assert.equal(saved, posted[0], '落盘配置与提交给运行侧的一致');
});

test('写回拿不到专属入口端口时退回 127.0.0.2:51887，老宿主照常写回', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  let posted = '';
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/relay/status')) {
      // 老宿主状态口没有 lan.ingressPort，但不算探测失败。
      return { ok: true, status: 200, json: async () => ({ enabled: true }) };
    }
    if (init?.method === 'POST') {
      posted = JSON.parse(init.body).config;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw new Error(`不该请求 ${url}`);
  };
  await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async () => ({ remote: '192.0.2.10:51887', health: { apiVersion: '1.2.3' } }),
    waitHealthFn: async () => { throw new Error('状态口已给出 health'); },
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  });
  assert.match(posted, /localIP = "127\.0\.0\.2"/);
  assert.match(posted, /localPort = 51887/);
});

test('写回已有手工配置：地址、端口与额外代理全不动', async () => {
  const custom = [
    'serverAddr = "192.0.2.10"',
    '[[proxies]]',
    'name = "dsh-mobile"',
    'type = "tcp"',
    'localIP = "127.0.0.3"',
    'localPort = 51888',
    'remotePort = 51889',
    '',
    '[[proxies]]',
    'name = "other"',
    'type = "tcp"',
    'localIP = "127.0.0.1"',
    'localPort = 9000',
    '',
  ].join('\n');
  seedWriteback(custom);
  const { stepWriteback } = await serverPromise;
  let posted = '';
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/relay/status')) {
      return { ok: true, status: 200, json: async () => ({ enabled: true, lan: { ingressPort: 58015 } }) };
    }
    if (init?.method === 'POST') {
      posted = JSON.parse(init.body).config;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    throw new Error(`不该请求 ${url}`);
  };
  await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async () => ({ remote: '192.0.2.10:51887', health: { apiVersion: '1.2.3' } }),
    waitHealthFn: async () => { throw new Error('状态口已给出 health'); },
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  });
  assert.equal(posted, custom, '已有用户配置原样提交，不自动改地址或端口');
  assert.equal(fs.readFileSync(path.join(HOME, 'mobile-deploy-frp', 'frpc.toml'), 'utf8'), custom);
});

/** 用真实源码副本把落点改回旧判据，独立进程跑新配置回归；必须转红。 */
function mutationProbe(copy) {
  const script = `
    const test = require('node:test');
    const dshHome = process.env.DSH_HOME;
    const target = require(process.env.DSH_MUTANT_PATH);
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = path.join(dshHome, 'mobile-deploy-frp');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'frp-token'), 'a'.repeat(48));
    fs.writeFileSync(path.join(dshHome, 'mobile-setup-state.json'), JSON.stringify({ serverIp: '192.0.2.10' }));
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith('/api/relay/status')) {
        return { ok: true, status: 200, json: async () => ({ enabled: true, lan: { ingressPort: 58015 } }) };
      }
      if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true }) };
      throw new Error('unexpected ' + url);
    };
    const deps = {
      fetchImpl,
      endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
      waitLinked: async () => ({ remote: '192.0.2.10:51887', health: { apiVersion: '1.2.3' } }),
      waitHealthFn: async () => { throw new Error('status should supply health'); },
      finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
    };
    test('新生成配置落专属回环入口', async () => {
      await target.stepWriteback(deps);
      const saved = fs.readFileSync(path.join(dir, 'frpc.toml'), 'utf8');
      if (!/localIP = "127\\.0\\.0\\.2"/.test(saved) || !/localPort = 58015/.test(saved)) {
        throw new Error('旧判据没被识破：' + saved);
      }
    });
  `;
  const mutantHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-mutant-'));
  const runner = path.join(mutantHome, 'probe.cjs');
  fs.writeFileSync(runner, script);
  const { NODE_TEST_CONTEXT: _ignored, ...childEnv } = process.env;
  try {
    return { status: 0, output: childProcess.execFileSync(process.execPath, ['--test', runner], {
      encoding: 'utf8',
      env: { ...childEnv, DSH_HOME: mutantHome, DSH_MUTANT_PATH: path.resolve(copy) },
      cwd: path.join(__dirname, '..'),
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 20000,
    }) };
  } catch (error) {
    return { status: error.status ?? -1, output: `${error.stdout || ''}\n${error.stderr || ''}` };
  } finally {
    fs.rmSync(mutantHome, { recursive: true, force: true });
  }
}

test('变异：把落点改回写死 127.0.0.1:51887，新回归必须转红', () => {
  const file = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js');
  const source = fs.readFileSync(file, 'utf8');
  const copy = path.join(path.dirname(file), `__setup-deploy-ingress-mutant-${process.pid}.cjs`);
  const mutable = (src) => src
    .replace('const DEDICATED_LOOPBACK_HOST = \'127.0.0.2\';', 'const DEDICATED_LOOPBACK_HOST = \'127.0.0.1\';')
    .replace('frpcConfigFn = frpcConfig,', 'frpcConfigFn = (ip, secret) => frpcConfig(ip, secret, 51887),');
  const mutant = mutable(source);
  assert.notEqual(mutant, source, '变异点必须存在，否则这条守卫是摆设');
  fs.writeFileSync(copy, mutant);
  try {
    const base = mutationProbe(file);
    assert.equal(base.status, 0, `未变异时探针应正常退出：${base.output}`);
    assert.ok(base.output && base.output.length > 0, '基线探针应有输出');
    assert.match(base.output, /^✔ /m, '未变异时新回归基线为绿');
    assert.match(base.output, /fail 0/, '基线没有失败用例');
    const result = mutationProbe(copy);
    assert.notEqual(result.status, 0, '改回旧判据后探针必须失败');
    assert.match(result.output, /fail 1/, '改回旧判据后新回归必须转红');
    assert.match(result.output, /^✖ 新生成配置落专属回环入口/m, '新回归转红');
    assert.match(result.output, /旧判据没被识破/, '红在落点断言上，不是加载失败');
  } finally {
    fs.rmSync(copy, { force: true });
  }
});

test('写回等重启超时（首次下载 frpc）不算失败：改用 waitFrpLinked 续等，连通后照常结算', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  let postSignal = null;
  const fetchImpl = async (_url, init) => { postSignal = init.signal; throw timeoutError(); };
  let linkedArgs = null;
  const waitLinked = async (host, port, ip) => {
    linkedArgs = [host, port, ip];
    return { remote: `${ip}:51887`, health: { ok: true, service: 'dsh-mobile-plugin', apiVersion: '1.2.3' } };
  };

  const result = await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked,
    waitHealthFn: async () => { throw new Error('状态口已给出 health 时不该再探外网'); },
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  });

  assert.ok(postSignal instanceof AbortSignal, '写回仍走带超时的 fetch');
  assert.deepEqual(linkedArgs, ['127.0.0.1', 58782, '192.0.2.10'], '超时后接着轮询链路');
  assert.equal(result.remote, '192.0.2.10:51887');
  assert.equal(result.health.apiVersion, '1.2.3');
  const state = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(state.frpRunning, true);
  assert.equal(state.frpRemoteAddress, '192.0.2.10:51887');
});

test('写回超时按首次下载预算放宽，不再是 60 秒', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  assert.match(source, /const WRITEBACK_TIMEOUT = 10 \* 60_000/, '按单源硬上限 max(空闲 120s×5, 60s) 放宽');
  assert.match(source, /signal: AbortSignal\.timeout\(WRITEBACK_TIMEOUT\)/);
  assert.doesNotMatch(source, /AbortSignal\.timeout\(60_000\)/, '60 秒短于首次下载预算，必然误报');
});

test('写回真失败（HTTP 非 2xx）仍当场报错，不拿等待掩盖', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  let waited = 0;
  await assert.rejects(stepWriteback({
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: 'boom' }) }),
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async () => { waited += 1; return { remote: 'x' }; },
    waitHealthFn: async () => ({}),
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  }), /写回插件失败（HTTP 500）/);
  assert.equal(waited, 0, '真失败不该再等链路');
});

test('超时后链路到上限仍不通，才报 frpc 没接上', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  await assert.rejects(stepWriteback({
    fetchImpl: async () => { throw timeoutError(); },
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async () => { throw new Error('frpc 没接上 192.0.2.10:51887'); },
    waitHealthFn: async () => ({}),
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  }), /frpc 没接上 192\.0\.2\.10:51887/);
});

test('等链路到上限的报错：人话 + frp 原因/下载进度 + 可直接重试写回，原始状态留作附注', async () => {
  const { waitFrpLinked } = await serverPromise;
  const pauses = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('/api/relay/status')) {
      return {
        ok: true,
        json: async () => ({
          frp: {
            running: true,
            error: 'login to server failed: dial tcp 192.0.2.10:7000: i/o timeout',
            starting: false,
            retrying: false,
            downloadedBytes: 1024,
            totalBytes: 4096,
          },
        }),
      };
    }
    throw new Error('health timeout');
  };

  await assert.rejects(
    waitFrpLinked('127.0.0.1', 58782, '192.0.2.10', {
      attempts: 2,
      interval: 1,
      fetchImpl,
      pause: async (ms) => { pauses.push(ms); },
    }),
    (error) => {
      assert.match(error.message, /配置已经写好并保存在这台机器上/, '先告诉用户配置没丢');
      assert.match(error.message, /192\.0\.2\.10:51887/, '说清还差哪条隧道');
      assert.match(error.message, /login to server failed: dial tcp/, '带上 frp 自己报的原因');
      assert.match(error.message, /1024\/4096 字节/, '带上下载进度');
      assert.match(error.message, /重试「写回」这一步/, '给出下一步动作');
      assert.match(error.message, /附注（原始状态）/, '原始状态留作排查附注');
      return true;
    },
  );
  assert.equal(pauses.length, 1, '最后一次失败后不再多睡一轮');
});

test('等链路：状态显示还在下载/退避且字节递进时续等，链路晚到也判成功', async () => {
  const { waitFrpLinked } = await serverPromise;
  let polls = 0;
  const fetchImpl = async (url) => {
    if (!String(url).includes('/api/relay/status')) throw new Error('health timeout');
    const index = polls;
    polls += 1;
    if (index === 5) {
      return {
        ok: true,
        json: async () => ({ frp: { running: true, starting: false, retrying: false, remoteAddress: '192.0.2.10:51887', downloadedBytes: 8192 } }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        frp: {
          starting: index === 0,
          retrying: index > 0,
          downloadedBytes: index === 0 ? 0 : 1024 * index,
          totalBytes: 8192,
          error: 'still downloading frpc',
        },
      }),
    };
  };

  const linked = await waitFrpLinked('127.0.0.1', 58782, '192.0.2.10', {
    attempts: 3,
    interval: 1,
    fetchImpl,
    pause: async () => {},
  });

  assert.equal(linked.remote, '192.0.2.10:51887', '下载有进展时不该被 80 秒静止窗口判死');
  assert.equal(polls, 6, '一路等到远端地址出现');
});


// 2026-12-27：反馈 8127:23931 —— 本机没装 ssh.exe 是确定性失败，立刻报缺客户端，不能按 sshd 未就绪重试 40 次。
test('本机缺 ssh.exe：立刻报缺客户端，不按实例未就绪重试、不等待', async () => {
  const { waitSshReady } = await serverPromise;
  const { missingSshClient } = require('../lib/agent/ssh-bin.js');
  let calls = 0;
  const pauses = [];
  const error = await waitSshReady('192.0.2.10', async () => {
    calls += 1;
    throw missingSshClient('ssh');
  }, {
    attempts: 40,
    interval: 2000,
    pause: async (ms) => { pauses.push(ms); },
  }).then(() => null, (caught) => caught);

  assert.ok(error, '缺客户端必须失败，不能继续');
  assert.match(error.message, /没找到系统自带的 SSH 客户端/, '要点明缺客户端，不包进「SSH 连不上」');
  assert.equal(error.code, 'SSH_CLIENT_MISSING');
  assert.doesNotMatch(error.message, /已重试/);
  assert.equal(calls, 1, '缺客户端只探一次');
  assert.deepEqual(pauses, [], '不能等待 sshd 就绪');
});

// 2026-12-27：Windows 私钥 ACL 过宽（继承授权）被 OpenSSH 拒绝是确定性失败：
// 以前按「sshd 还没就绪」重试 40 次、白等 80 秒再报成「连不上/查安全组」，把归因引错。
test('私钥权限被 OpenSSH 拒绝：只探 1 次就抛，文案给 icacls 修复命令并说清重试无用', async () => {
  const { waitSshReady } = await serverPromise;
  let calls = 0;
  const pauses = [];
  const error = await waitSshReady('192.0.2.10', async () => {
    calls += 1;
    throw new Error('Bad permissions. Try removing permissions for user: S-1-5-32-545 @@@\nUNPROTECTED PRIVATE KEY FILE!');
  }, {
    attempts: 40,
    interval: 2000,
    pause: async (ms) => { pauses.push(ms); },
  }).then(() => null, (caught) => caught);

  assert.ok(error, '私钥权限错误必须失败，不能继续往下走');
  assert.match(error.message, /icacls ".*mobile-deploy-key\.pem" \/inheritance:r \/grant:r/, '要给可照抄的收紧命令');
  assert.match(error.message, /SYSTEM:R Administrators:R/, '命令里要保留系统与服务账号');
  assert.match(error.message, /重试不会变好/, '要说清重试没用，别让人干等');
  assert.doesNotMatch(error.message, /已重试|安全组/, '不能再包成「连不上（已重试 40 次）/查安全组」');
  assert.equal(calls, 1, '确定性失败只探一次');
  assert.deepEqual(pauses, [], '不能等待 sshd 就绪');
});

// 2026-12-27：收紧参数单独钉住：必须自己去继承（/inheritance:r），不能只靠 unlock 那条顺带覆盖。
test('Windows 收紧私钥 ACL 自己去继承、只留当前用户读 + SYSTEM + Administrators', async () => {
  const { lockDownKeyFile } = await serverPromise;
  const file = path.join(HOME, 'lockdown-args-key.pem');
  const calls = [];
  await lockDownKeyFile(file, {
    platform: 'win32',
    run: (bin, args, _opts, cb) => { calls.push({ bin, args }); cb(null, '', ''); },
  });

  assert.equal(calls.length, 1, '一份私钥收紧一次');
  assert.equal(calls[0].bin, 'icacls');
  assert.equal(calls[0].args[0], file, '收紧的必须是这把私钥');
  assert.deepEqual(calls[0].args.slice(1, 3), ['/inheritance:r', '/grant:r'], '先断继承再授权');
  assert.ok(calls[0].args.includes('SYSTEM:R') && calls[0].args.includes('Administrators:R'), '保留系统与服务账号');
});

// 2026-12-27：收紧失败以前被静默吞掉、还把缓存标成已收紧；现在必须留痕、且不许当成功。
test('收紧私钥 ACL 失败：失败落进 notice、不当成已收紧，下次连接前再试', async () => {
  seedSetup();
  const { lockDownKeyFile } = await serverPromise;
  const file = path.join(HOME, 'lockdown-fail-key.pem');
  let calls = 0;
  const run = () => { calls += 1; throw new Error('icacls: 拒绝访问'); };

  await assert.doesNotReject(
    () => lockDownKeyFile(file, { platform: 'win32', run }),
    '收紧失败不能阻断连接，真原因仍由 ssh 给出',
  );
  const notice = String(JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8')).notice || '');
  assert.match(notice, /私钥权限没能自动收紧/, '失败要让人看得见，不能静默吞掉');
  assert.match(notice, /icacls .*\/inheritance:r/, 'notice 里也要给能照抄的修法');
  assert.match(notice, /拒绝访问/, '带上原始原因，别只说一句失败');

  // keyFileLocked 没被置成「已收紧」：下一次连接前还会再跑一次，不会被缓存短路。
  await lockDownKeyFile(file, { platform: 'win32', run });
  assert.equal(calls, 2, '失败不该被缓存成已收紧');
});

// 2026-12-31：反馈 9156:26864 —— EDR 杀 frpc 后 waitLinked 早退仍让六步全 done、51887 却不通。
test('最终 health 复核不通：带最终 frp.status() 原因报人话，写回步落 error 不进 done', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  const fetchImpl = async (url, init) => {
    if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (String(url).endsWith('/api/relay/status')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          enabled: true,
          frp: {
            running: false, starting: false, retrying: false,
            error: 'frpc.exe was killed by EDR', downloadedBytes: 8192, totalBytes: 8192,
          },
        }),
      };
    }
    throw new Error('最终 health 不该再从这里通过');
  };
  await assert.rejects(stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    // 模拟 waitLinked 两条早退之一已经通过，随后 frpc 被杀。
    waitLinked: async (_host, _port, ip) => ({ remote: `${ip}:51887`, health: { ok: true, service: 'dsh-mobile-plugin' } }),
    waitHealthFn: async () => { throw new Error('状态口已给出 health'); },
    finalHealthFn: async () => null,
  }), (error) => {
    assert.match(error.message, /配置已经写好并保存在这台机器上/, '先说配置没丢');
    assert.match(error.message, /frpc 当前没有在跑/, '带上最终 frpc 运行态');
    assert.match(error.message, /frpc\.exe was killed by EDR/, '带最终 frp.status() 的原因');
    assert.match(error.message, /重试「写回」这一步/, '给出下一步');
    return true;
  });
  const state = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(state.frpRunning, undefined, '不通就不能写 frpRunning:true 的假完成态');
  assert.equal(state.done, undefined, '写回失败不进 done');
  assert.equal(state.notice, undefined, '最终复核失败由写回步 error 承载，不冒充成功态的 notice');
});

test('最终 health 正常但 frpc.running=false（OpenSSH / 手工隧道）：仍成功，只单独记降级字段', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  const fetchImpl = async (url, init) => {
    if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (String(url).endsWith('/api/relay/status')) {
      return { ok: true, status: 200, json: async () => ({ enabled: true, frp: { running: false, error: '' } }) };
    }
    throw new Error(`不该请求 ${url}`);
  };
  const result = await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async (_host, _port, ip) => ({ remote: `${ip}:51887`, health: { apiVersion: '1.0.0' } }),
    waitHealthFn: async () => { throw new Error('状态口已给出 health'); },
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  });
  assert.equal(result.remote, '192.0.2.10:51887');
  const state = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(state.frpRunning, true, '公网入口通就算写回成功，不把 frpc.running 设为前置');
  assert.equal(state.frpFinalRunning, false, '最终 frpc 运行态单独记');
  assert.match(state.frpDegraded, /手工隧道 \/ OpenSSH/, '降级提示说清可能的成因');
  assert.match(state.frpDegraded, /重试写回/, '降级提示指向重试入口');
  assert.equal(state.notice, undefined, '降级提示绝不写 notice（失败通道）');
  assert.equal(state.done, undefined, 'done 的语义仍由六步收尾决定，不在这里动');
});

test('最终 health 正常且 frpc.running=true：记最终运行态，不写降级字段', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  const fetchImpl = async (url, init) => {
    if (init?.method === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (String(url).endsWith('/api/relay/status')) {
      return { ok: true, status: 200, json: async () => ({ enabled: true, frp: { running: true, remoteAddress: '192.0.2.10:51887' } }) };
    }
    throw new Error(`不该请求 ${url}`);
  };
  await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async (_host, _port, ip) => ({ remote: `${ip}:51887`, health: { apiVersion: '1.0.0' } }),
    waitHealthFn: async () => { throw new Error('状态口已给出 health'); },
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  });
  const state = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(state.frpFinalRunning, true);
  assert.equal(state.frpDegraded, undefined, 'frpc 正常时不该出现降级提示');
});

test('页面与部署口接住降级字段：完成态旁给提示与「重试写回」入口', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  const doneAt = page.indexOf('全部配置完成，点下面的「下一步」看结果');
  assert.ok(doneAt >= 0);
  const doneSection = page.slice(doneAt, doneAt + 900);
  assert.match(doneSection, /state\.frpDegraded/, '降级提示只在有该字段时显示');
  assert.match(doneSection, /action: 'retry-writeback'/, '重试入口真打到写回重跑动作');
  assert.match(doneSection, /重试写回/);
  const deploy = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  assert.match(deploy, /body\.action === 'retry-writeback'/, '后端要有对应的重试动作');
  assert.match(deploy, /'frpFinalRunning', 'frpDegraded'/, '换地域时两个字段一起清掉');
  const html = fs.readFileSync(path.join(__dirname, '..', 'lib', 'panel', 'index.html'), 'utf8');
  assert.match(html, /frpDegraded/, '面板产物要同步降级字段');
  assert.match(html, /retry-writeback/, '面板产物要同步重试入口');
});
