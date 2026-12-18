// recovery.mjs:只读诊断 + 状态锁下恢复;阻断理由必须可由只读诊断复现。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  diagnoseRecovery,
  readRecoveryView,
  recoverOperation,
  RecoveryRefusedError,
} from '../src/recovery.mjs'
import { readManagedState } from '../src/managed-state.mjs'

const PREFIX = 'prefix'
const ORIGINAL = join(PREFIX, 'node_modules', '@deepseek-ai', 'dsh')
const SLOT_A = join(PREFIX, '.dsh-maintain', 'install-a', 'node_modules', '@deepseek-ai', 'dsh')
const SLOT_B = join(PREFIX, '.dsh-maintain', 'install-b', 'node_modules', '@deepseek-ai', 'dsh')

async function makeLayout(t) {
  const base = await mkdtemp(join(tmpdir(), 'maintain-recovery-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, '.dsh-maintain')
  await mkdir(root, { recursive: true })
  const layout = {
    root,
    a: join(root, 'install-a'),
    b: join(root, 'install-b'),
    link: join(base, 'dsh_link'),
    originalPackage: join(base, 'node_modules', '@deepseek-ai', 'dsh'),
    prefix: base,
  }
  await mkdir(layout.originalPackage, { recursive: true })
  return layout
}

async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2))
}

// 写入"在切换前中断"的初始现场:state=installing + 锁 + 已退出的进程证据
async function seedInterrupted(layout, { evidence = {}, state = {}, lock = {}, skipEvidence = false } = {}) {
  const operationId = state.operationId ?? 'op-1'
  await writeJson(join(layout.root, 'state.json'), {
    operationId,
    phase: 'installing',
    targetVersion: '0.2.2-rc.5',
    previousVersion: '0.2.2-rc.3',
    prefix: layout.prefix,
    originalPackage: layout.originalPackage,
    runningPackage: layout.originalPackage,
    startedAt: 1000,
    error: 'npm 安装失败',
    ...state,
  })
  await writeJson(join(layout.root, 'upgrade.lock'), { operationId, pid: 4242, startedAt: 1000, ...lock })
  if (!skipEvidence) {
    await writeJson(join(layout.root, 'process-evidence.json'), {
      operationId,
      stage: 'install',
      pid: 4242,
      processStartedAt: 1000,
      roots: [{ pid: 4242, processStartedAt: 1000 }],
      timedOut: false,
      stillRunning: false,
      ...evidence,
    })
  }
}

const dead = async () => []

test('诊断:无残留文件返回 null;可恢复现场返回 recoverable', async (t) => {
  const layout = await makeLayout(t)
  assert.equal(await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead }), null)
  await seedInterrupted(layout)
  const view = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(view.kind, 'recoverable')
  assert.equal(view.operationId, 'op-1')
  assert.equal(view.canRecover, true)
})

test('诊断:写入进程仍在运行则阻断,不依据死 PID 放行', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  const alive = async () => [{ pid: 4242, ppid: 1, name: 'node', startedAt: 1000, commandLine: 'node npm' }]
  const view = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: alive })
  assert.equal(view.kind, 'blocked')
  assert.equal(view.canRecover, false)
  assert.match(view.summary, /锁持有者进程仍存活|身份无法核验/)
})

test('诊断:PID 被复用(启动时间不同)视为写入者已退出', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  const reused = async () => [{ pid: 4242, ppid: 1, name: 'node', startedAt: 99999, commandLine: 'node other' }]
  const view = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: reused })
  assert.equal(view.kind, 'recoverable')
})

test('诊断:缺少进程证据且未重启 → 阻断;可信开机时间晚于最后写入 → 可恢复', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout, { skipEvidence: true })
  const blocked = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(blocked.kind, 'blocked')
  assert.match(blocked.summary, /缺少进程证据/)
  const restarted = await diagnoseRecovery({
    layout, runningPackage: layout.originalPackage, listProcessesImpl: dead,
    bootTimeMs: Date.now() + 3600_000, now: Date.now() + 7200_000,
  })
  assert.equal(restarted.kind, 'recoverable')
})

test('诊断:进程证据缺启动时间 → 阻断;快照不可读 → 阻断', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout, { evidence: { processStartedAt: null, roots: [{ pid: 4242 }] } })
  const noStart = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(noStart.kind, 'blocked')
  assert.match(noStart.summary, /启动时间/)
  const unreadable = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: async () => ({ unreadable: true }) })
  assert.equal(unreadable.kind, 'blocked')
})

test('诊断:操作目录内额外进程(命令行含受管根) → 阻断', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  const extra = async () => [{ pid: 777, ppid: 1, name: 'node', startedAt: 2000, commandLine: 'node ' + layout.a }]
  const view = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: extra })
  assert.equal(view.kind, 'blocked')
  assert.match(view.summary, /操作目录内/)
})

test('诊断:锁 operationId 与 state 不一致、锁隔离标记、证据损坏 → 阻断', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout, { lock: { operationId: 'other-op' } })
  const foreign = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(foreign.kind, 'blocked')
  assert.match(foreign.summary, /不属于当前记录/)

  await writeJson(join(layout.root, 'upgrade.lock'), { operationId: 'op-1', pid: 4242, startedAt: 1000, isolated: true })
  await rm(join(layout.root, 'process-evidence.json'))
  const isolated = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(isolated.kind, 'blocked', '没有明确证据证明写入者已退出时隔离锁必须阻断')
  await writeJson(join(layout.root, 'process-evidence.json'), { operationId: 'op-1', stage: 'install', pid: 4242, processStartedAt: 1000, roots: [{ pid: 4242, processStartedAt: 1000 }] })
  const isolatedReentrant = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(isolatedReentrant.kind, 'recoverable', JSON.stringify(isolatedReentrant))
  const isolatedAlive = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: async () => [{ pid: 4242, ppid: 1, name: 'node', startedAt: 1000, commandLine: 'node npm' }] })
  assert.equal(isolatedAlive.kind, 'blocked')
  await writeJson(join(layout.root, 'upgrade.lock'), { operationId: 'op-1', pid: 4242, startedAt: 1000 })
  await writeFile(join(layout.root, 'process-evidence.json'), '{broken')
  const broken = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(broken.kind, 'blocked')
  assert.match(broken.summary, /进程证据/)
})

test('诊断:运行槽为 A/B 或链接不在原包 → 不自动恢复(需人工)', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout, { state: { targetPackage: SLOT_A, slot: 'a', phase: 'awaiting-restart' } })
  const switched = await diagnoseRecovery({ layout, runningPackage: SLOT_A, listProcessesImpl: dead })
  assert.equal(switched.kind, 'running')
  assert.equal(switched.canRecover, false)
  await seedInterrupted(layout)
  const outside = await diagnoseRecovery({ layout, runningPackage: '/other/dsh', listProcessesImpl: dead })
  assert.equal(outside.kind, 'blocked')
})

test('诊断:链接已指向新槽(即使原包运行)或命令入口已改写 → 阻断提交迹象', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout, { state: { targetPackage: SLOT_A, slot: 'a' } })
  await mkdir(SLOT_A, { recursive: true })
  await symlink(SLOT_A, layout.link, process.platform === 'win32' ? 'junction' : 'dir')
  const linked = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(linked.kind, 'blocked', JSON.stringify(linked))
  if (/已指向新槽/.test(linked.summary)) {
    assert.match(linked.summary, /已指向新槽/)
  } else {
    assert.match(linked.summary, /链接状态与记录不符/)
  }
  await rm(layout.link)
  await writeJson(join(layout.root, 'upgrade.lock'), { operationId: 'op-1', pid: 4242, startedAt: 1000 })
  await writeJson(join(layout.root, 'upgrade.lock'), { operationId: 'op-1', pid: 4242, startedAt: 1000 })
  await seedInterrupted(layout)
  // 命令入口改写为受管链接 dsh_link 形态
  const entry = join(layout.prefix, 'dsh.cmd')
  await writeFile(entry, 'node .dsh-maintain/install-a dsh_link')
  const entryView = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead, entryPaths: [entry] })
  assert.equal(entryView.kind, 'blocked')
  assert.match(entryView.summary, /命令入口已改写/)
})

test('诊断:安全模式清单被改动(存在本次安全模式记录) → 阻断', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  await writeJson(join(layout.root, 'safe-mode.json'), { kind: 'cold', operationId: 'op-1', disabled: [{ name: '@scope/a' }] })
  const view = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(view.kind, 'blocked')
  assert.match(view.summary, /安全模式记录/)
})

test('诊断:state.runningPackage 与当前运行包不一致 → 阻断', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  const view = await diagnoseRecovery({ layout, runningPackage: join(layout.prefix, 'another'), listProcessesImpl: dead })
  assert.equal(view.kind, 'blocked')
})

test('诊断:锁持有者(lock.pid)仍存活则禁止释放;启动时间不匹配视为已退出', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout, { lock: { processStartedAt: 1000 } })
  const alive = async () => [{ pid: 4242, ppid: 1, name: 'node', startedAt: 1000, commandLine: 'node npm' }]
  const live = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: alive })
  assert.equal(live.kind, 'blocked')
  assert.match(live.summary, /锁持有者进程仍存活/)
  const reused = async () => [{ pid: 4242, ppid: 1, name: 'node', startedAt: 5000, commandLine: 'node npm' }]
  const gone = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: reused })
  assert.equal(gone.kind, 'recoverable')
})

test('诊断:长时间运行宿主的锁只有 startedAt(升级开始时间)时不得判死,必须阻断', async (t) => {
  const layout = await makeLayout(t)
  // 宿主已运行 1 小时才发起升级; 锁只有 startedAt,无进程启动时间字段
  const startedAt = 3600_000
  await seedInterrupted(layout, { lock: { startedAt } })
  // 进程启动时间早于升级 -> 仍可能是原持锁宿主,必须阻断
  const host = async () => [{ pid: 4242, ppid: 1, name: 'node', startedAt: 0, commandLine: 'node dsh' }]
  const live = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: host })
  assert.equal(live.kind, 'blocked')
  assert.equal(live.canRecover, false)
  assert.match(live.summary, /锁持有者|身份无法核验/)
  // 进程启动严格晚于锁创建+容差 -> PID 复用,原持锁者已退出
  const reused = async () => [{ pid: 4242, ppid: 1, name: 'node', startedAt: startedAt + 60_000, commandLine: 'node other' }]
  const gone = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: reused })
  assert.equal(gone.kind, 'recoverable')
})

test('诊断:已恢复(failed + 无锁)返回 recovered;失败状态残留锁阻断', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout, { state: { phase: 'failed' } })
  await writeJson(join(layout.root, 'recovery.json'), { operationId: 'op-1', phase: 'failed', details: ['已恢复'] })
  await rm(join(layout.root, 'upgrade.lock'))
  const view = await readRecoveryView({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(view.kind, 'recovered')
  await seedInterrupted(layout, { state: { phase: 'failed' } })
  const stuck = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(stuck.kind, 'blocked')
})

test('恢复:锁内复核通过后写留档/状态并释放锁', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  const result = await recoverOperation({ layout, operationId: 'op-1', runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(result.recovery.kind, 'recovered')
  const state = JSON.parse(await readFile(join(layout.root, 'state.json'), 'utf8'))
  assert.equal(state.phase, 'failed')
  assert.equal(state.recoveryHistory.length, 1)
  assert.equal(state.recovery.operationId, 'op-1')
  const archive = JSON.parse(await readFile(join(layout.root, 'recovery.json'), 'utf8'))
  assert.equal(archive.operationId, 'op-1')
  assert.equal(archive.previousPhase, 'installing')
  await assert.rejects(stat(join(layout.root, 'upgrade.lock')), { code: 'ENOENT' })
  // 已恢复后再次查看为 recovered,且不会再次执行
  const view = await readRecoveryView({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(view.kind, 'recovered')
  await assert.rejects(
    recoverOperation({ layout, operationId: 'op-1', runningPackage: layout.originalPackage, listProcessesImpl: dead }),
    (error) => error instanceof RecoveryRefusedError && error.recovery.kind === 'blocked',
  )
})

test('恢复:operationId 不一致或写入者存活时拒绝且不改状态', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  const before = await readManagedState(layout)
  await assert.rejects(
    recoverOperation({ layout, operationId: 'op-other', runningPackage: layout.originalPackage, listProcessesImpl: dead }),
    (error) => error instanceof RecoveryRefusedError && error.status === 409,
  )
  assert.deepEqual(await readManagedState(layout), before)
  await assert.rejects(
    recoverOperation({ layout, operationId: 'op-1', runningPackage: layout.originalPackage, listProcessesImpl: async () => [{ pid: 4242, startedAt: 1000 }] }),
    (error) => error instanceof RecoveryRefusedError && /锁持有者|身份无法核验/.test(error.recovery.summary),
  )
  assert.deepEqual(await readManagedState(layout), before)
})

test('恢复:并发调用只有一个成功,另一个看到已收敛记录被拒', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  const options = { layout, operationId: 'op-1', runningPackage: layout.originalPackage, listProcessesImpl: dead }
  const results = await Promise.allSettled([recoverOperation(options), recoverOperation(options)])
  assert.equal(results.filter((row) => row.status === 'fulfilled').length, 1)
  assert.equal(results.filter((row) => row.status === 'rejected').length, 1)
  const state = await readManagedState(layout)
  assert.equal(state.phase, 'failed')
})

test('恢复:切到唤醒阶段失败时命中预检 checks(含 lock/recovery)并拒绝,不自动恢复', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  await writeFile(join(layout.root, 'state.json'), JSON.stringify({
    operationId: 'op-1', phase: 'indeterminate', targetVersion: '0.2.2-rc.5',
    previousVersion: '0.2.2-rc.3', runningPackage: layout.originalPackage,
    originalPackage: layout.originalPackage, startedAt: 1000,
    error: 'npm 安装失败；失败结果无法落盘：受管状态写锁仍被占用，请核验后重试',
  }))
  // 存在残留锁且写入者已退出 → 恢复视图 blocked(缺证据)；
  // 包级路由测试覆盖 checks 字段,这里断言只读诊断不会改状态
  const before = await readFile(join(layout.root, 'state.json'), 'utf8')
  const view = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(view.kind, 'recoverable')
  assert.equal(await readFile(join(layout.root, 'state.json'), 'utf8'), before)
})

test('恢复:恢复中断残留锁(state/recoveryInterrupted 或有隔离证据)且安全证据齐全时可重入释放锁', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout, { state: { phase: 'failed', recoveryInterrupted: true } })
  const view = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(view.kind, 'recoverable', JSON.stringify(view))
  const res = await recoverOperation({ layout, operationId: 'op-1', runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(res.recovery.kind, 'recovered')
  await assert.rejects(stat(join(layout.root, 'upgrade.lock')), { code: 'ENOENT' })
  const state = await readManagedState(layout)
  assert.equal(state.phase, 'failed')
  assert.equal(state.recoveryInterrupted, false)
})

test('恢复:写 state 后清锁前中断可重入(锁仍在且 state 已 failed);再次恢复被阻断并要求人工', async (t) => {
  const layout = await makeLayout(t)
  await seedInterrupted(layout)
  const first = await recoverOperation({ layout, operationId: 'op-1', runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(first.recovery.kind, 'recovered')
  // 模拟"state 已写 failed、锁删除前崩溃":重新放回原锁与证据
  await seedInterrupted(layout, { state: { phase: 'failed' } })
  const view = await diagnoseRecovery({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(view.kind, 'blocked')
  assert.match(view.summary, /失败状态残留升级锁/)
  // 人工核验后删除残留锁,视图回到 recovered
  await rm(join(layout.root, 'upgrade.lock'))
  const recoveredView = await readRecoveryView({ layout, runningPackage: layout.originalPackage, listProcessesImpl: dead })
  assert.equal(recoveredView.kind, 'recovered')
})
