// 宿主以 --input-type=module --eval=... 启动时，fork 的 worker 不许重跑宿主 eval。
'use strict'

/**
 * 回归：7040:21157，macOS 桌面宿主由 `node --input-type=module --eval=...` 拉起时，
 * fork worker 若沿用 process.execArgv，Node 内置的防 fork 炸弹只认 `--eval <code>`
 * 两参数形式，`--eval=<code>` 会让子进程把宿主 eval 再跑一遍并退出 1，表现为
 * 局域网端口无监听、写回无上游、sidecar facade exited 1。
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { createRequire } = require('node:module')

const FACADE = path.join(__dirname, '..', 'lib', 'sidecar-facade.cjs')

function runEvalHost(execArgvPrefix) {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-exec-argv-')), 'result.json')
  // 宿主入口源码：先给重入打闸门（否则回退修复时会 fork 炸弹），再劫持 fork 记录真实
  // 传入的 execArgv，最后按真实链路 start() 起 worker。
  const code = `
import fs from 'node:fs'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
const marker = ${JSON.stringify(marker)}
if (process.env.DSH_TEST_EVAL_DEPTH === '1') {
  fs.writeFileSync(marker + '.rerun', JSON.stringify({ execArgv: process.execArgv }))
  process.exit(1)
}
// fork 继承这份 env：未剥掉入口参数时，worker 重跑 eval 会立即撞上上面的闸门并退出 1，
// 不会继续向下 fork。
process.env.DSH_TEST_EVAL_DEPTH = '1'
const require = createRequire(process.env.DSH_TEST_FACADE)
const cp = require('node:child_process')
const realFork = cp.fork
let captured = null
cp.fork = (...args) => { captured = args[2]?.execArgv; return realFork(...args) }
const { SidecarFacade } = require(process.env.DSH_TEST_FACADE)
const server = http.createServer((_req, res) => { res.writeHead(404); res.end('{}') })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const facade = new SidecarFacade({ parentPort: server.address().port, token: randomBytes(32).toString('hex') })
try {
  await facade.start()
  fs.writeFileSync(marker, JSON.stringify({ ok: true, execArgv: captured }))
} catch (error) {
  fs.writeFileSync(marker, JSON.stringify({ ok: false, error: String(error) }))
  process.exitCode = 1
} finally {
  await facade.stop()
  await new Promise(resolve => server.close(resolve))
}
`
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...execArgvPrefix, `--eval=${code}`], {
      env: { ...process.env, DSH_TEST_FACADE: FACADE },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    child.once('exit', (exitCode) => {
      let result = null
      try { result = JSON.parse(fs.readFileSync(marker, 'utf8')) } catch { /* 入口没跑到写盘 */ }
      const rerun = fs.existsSync(`${marker}.rerun`)
      fs.rmSync(path.dirname(marker), { recursive: true, force: true })
      resolve({ code: exitCode, result, rerun, stderr })
    })
  })
}

async function captureForkExecArgv(argv) {
  const loaded = { exports: {} }
  const realRequire = createRequire(FACADE)
  const original = process.execArgv
  const child = new EventEmitter()
  Object.assign(child, { connected: true, exitCode: 1, signalCode: null })
  child.send = (_message, callback) => callback?.(null)
  child.kill = () => true
  let captured = null
  try {
    process.execArgv = argv
    new Function('require', 'module', 'exports', '__dirname', 'setTimeout', 'clearTimeout', fs.readFileSync(FACADE, 'utf8'))(
      name => name === 'node:child_process'
        ? { fork: (_worker, _args, options) => { captured = options.execArgv; return child } }
        : realRequire(name),
      loaded, loaded.exports, path.dirname(FACADE), () => ({ active: true }), () => {},
    )
    const facade = new loaded.exports.SidecarFacade({ parentPort: 1234, token: 'test' })
    const starting = facade.start()
    assert.ok(captured, 'start 必须调用 fork')
    child.emit('exit', 1)
    await assert.rejects(starting, /sidecar facade exited 1/)
    return captured
  } finally {
    process.execArgv = original
  }
}

test('真实复现：--input-type=module --eval=... 宿主 fork 的 worker 不再重跑 eval，其它参数保留', async () => {
  const run = await runEvalHost(['--expose-internals', '--input-type=module'])
  assert.equal(run.rerun, false, 'worker 不许重跑宿主 eval 入口')
  assert.equal(run.code, 0, `宿主入口应正常完成，result=${JSON.stringify(run.result)} stderr=${run.stderr}`)
  assert.deepEqual(run.result?.execArgv, ['--expose-internals'],
    '入口求值与输入模式参数必须剥掉，--expose-internals 等运行参数照旧继承')
})

test('过滤覆盖 eval/print/input-type 各参数形式，其余运行参数原样保留', async () => {
  const argv = [
    '--expose-internals', '--max-old-space-size=512',
    '--input-type=module', '--eval=host()', '--print=1',
    '--eval', 'host()', '-e', 'host()',
    '--print', '1', '-p', '1', '--input-type', 'commonjs',
    '--trace-warnings',
  ]
  assert.deepEqual(await captureForkExecArgv(argv),
    ['--expose-internals', '--max-old-space-size=512', '--trace-warnings'])
})
