import assert from 'node:assert/strict'
import children from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { workstationBusyReason } from '../../../scripts/compat/prune.mjs'
import { waitForNativeToken, withStation } from './e2e/station.mjs'

// 只替换进程和监听边界；工位、占用和释放走真实文件系统。
function fixture(t, stopping) {
  const compat = resolve(import.meta.dirname, '../../../.compat')
  mkdirSync(compat, { recursive: true })
  assert.ok(lstatSync(compat).isDirectory())
  assert.equal(realpathSync.native(compat), compat)
  const install = mkdtempSync(join(compat, 'auth-station-'))
  const hostDir = join(install, 'dsh-host')
  for (const name of ['dsh', 'cordis-plugin-group', 'dsh-base', 'dsh-web-app', 'dsh-scope', 'dsh-session-data']) {
    const dir = join(hostDir, 'node_modules', '@deepseek-ai', name)
    mkdirSync(join(dir, 'lib'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version: '0.4.0-rc.1' }))
    if (name === 'dsh') writeFileSync(join(dir, 'lib/bin.js'), '')
  }
  const child = Object.assign(new EventEmitter(), {
    pid: process.pid + 1, exitCode: null, signalCode: null, connected: true,
    stdout: new PassThrough(), stderr: new PassThrough(),
  })
  const exit = () => {
    if (child.exitCode !== null) return
    child.exitCode = 0
    child.emit('exit', 0)
  }
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    exit()
    if (child.root) rmSync(child.root, { recursive: true, force: true })
    rmSync(install, { recursive: true, force: true })
  })
  t.mock.method(net, 'createServer', () => Object.assign(new EventEmitter(), {
    listen() { queueMicrotask(() => this.emit('listening')) }, close(callback) { callback() },
  }))
  t.mock.method(children, 'fork', (_, args, { cwd }) => {
    child.root = dirname(cwd)
    queueMicrotask(() => child.emit('message', { type: 'bound', port: Number(args.at(-1)) }))
    return child
  })
  const stop = () => { stopping(); exit() }
  t.mock.method(children, 'spawnSync', () => { stop(); return { status: 0 } })
  t.mock.method(process, 'kill', (pid, signal) => {
    if (signal === 0) return true
    assert.equal(pid, -child.pid)
    stop()
  })
  syncBuiltinESMExports()
  const run = callback => withStation({ mode: 'B', hostDir }, callback)
  return { child, install, exit, run }
}

test('公共工位正常收尾后才交付结果，释放两处占用', async t => {
  const { run, child, install } = fixture(t, () => {})
  assert.equal(await run(() => 'ready'), 'ready')
  assert.equal(existsSync(child.root), false)
  assert.equal(workstationBusyReason(install), null)
  assert.equal(workstationBusyReason(child.root), null)
})

test('宿主报告已监听时已超过启动截止，不交付工位并释放占用', async t => {
  const { run, child, install } = fixture(t, () => {})
  const clock = t.mock.method(Date, 'now', () => 0)
  child.once('message', () => clock.mock.mockImplementation(() => Number.MAX_SAFE_INTEGER))
  let invoked = false
  await assert.rejects(run(() => { invoked = true }), { fixture: 'bind-timeout' })
  assert.equal(invoked, false)
  assert.equal(existsSync(child.root), false)
  assert.equal(workstationBusyReason(install), null)
})

test('原生入口按首次有效发布时刻判定，晚读和重复发布不影响按时到达的入口', async t => {
  const { run, child } = fixture(t, () => {})
  await run(async station => {
    let now = station.deadline - 1
    t.mock.method(Date, 'now', () => now)
    const marker = `dsh web: ${station.base}/?token=`
    child.stdout.write(`${marker}first\n`)
    now = station.deadline + 1
    child.stdout.write(`${marker}second\n`)
    assert.ok(await waitForNativeToken(station) === 'first')
  })
})

test('最后一次等待中才到达截止线的入口不可使用，但故障观察仍能看到发布', async t => {
  const { run, child } = fixture(t, () => {})
  await run(async station => {
    let now = station.deadline - 1
    t.mock.method(Date, 'now', () => now)
    const marker = `dsh web: ${station.base}/?token=`
    child.stdout.write(`${marker}\n`)
    const pending = waitForNativeToken(station)
    now = station.deadline
    child.stdout.write(`${marker}late\n`)
    await assert.rejects(pending, { fixture: 'entry-unavailable' })
    assert.ok(station.nativeEntry())
  })
})

test('公共工位停机中取消，正常清理后仍必须拒绝成功结果', async t => {
  const { run, child, install } = fixture(t, () => process.emit('SIGINT'))
  await assert.rejects(run(() => 'ready'), { name: 'AbortError' })
  assert.equal(existsSync(child.root), false)
  assert.equal(workstationBusyReason(install), null)
})

test('宿主退出后移除子进程占用失败，不能将清理报告为成功', async t => {
  const { run, child } = fixture(t, () => {})
  const clean = fs.rmSync
  const pending = run(() => {
    t.mock.method(fs, 'rmSync', (path, ...args) => {
      if (path.includes(`.compat-use-${child.pid}-`) && path.endsWith(basename(child.root))) {
        clean(path, ...args)
        throw new Error('fixture-release')
      }
      return clean(path, ...args)
    })
    syncBuiltinESMExports()
  })
  await assert.rejects(pending, /fixture-release/)
})

test('停止失败后只要宿主还在，两处工位均不可回收；迟到退出才解除占用', async t => {
  const { run, child, install, exit } = fixture(t, () => { throw new Error('stop-failed') })
  await assert.rejects(run(() => 'ready'), /stop-failed/)
  const alive = pid => pid === child.pid && child.exitCode === null
  assert.equal(existsSync(child.root), true)
  for (const dir of [child.root, install]) assert.ok(workstationBusyReason(dir, alive))
  exit()
  for (const dir of [child.root, install]) assert.equal(workstationBusyReason(dir, () => true), null)
})

test('宿主第二处占用登记失败且停机异常时，原有双登记保护到退出', async t => {
  const { run, child, install, exit } = fixture(t, () => { throw new Error('stop-failed') })
  const write = fs.writeFileSync
  let invoked = false
  t.mock.method(fs, 'writeFileSync', (path, ...args) => {
    if (path.includes(`.compat-use-${child.pid}-`) && path.endsWith(basename(install))) throw new Error('claim-failed')
    return write(path, ...args)
  })
  syncBuiltinESMExports()
  await assert.rejects(run(() => { invoked = true }), /stop-failed/)
  assert.equal(invoked, false)
  for (const dir of [child.root, install]) assert.ok(workstationBusyReason(dir))
  exit()
  for (const dir of [child.root, install]) assert.equal(workstationBusyReason(dir, () => true), null)
})
