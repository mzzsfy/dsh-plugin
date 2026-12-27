// ACC-LIFE-47: failed-beforeRun 的两种来源的 cleared 与日志区显示。
// 来源一(清空点检查失败):没过清空点,cleared 不被这次改动——新建记录仍为假;
// 来源二(beforeRun 执行中途失败):已过清空点,cleared 为真,日志区显示这一轮已产生的输出。
// 日志区显示形态用客户端纯逻辑 displayModeOf 断言。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const CONFIG_ID = 'c-life47'
const TICK_MS = 20
const TICK_LIMIT = 250

const waitTerminal = async (service, runId) => {
  for (let i = 0; i < TICK_LIMIT; i += 1) {
    const state = service.recordOf(runId)?.state
    if (['exited', 'stopped', 'failed-beforeRun', 'failed-spawn', 'failed-exit', 'failed-build'].includes(state)) return state
    await delay(TICK_MS)
  }
  return null
}

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url)
const loadClient = async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  let define = null
  const react = { createElement: () => null, useState: () => [undefined, () => {}], useEffect: () => {}, useRef: () => ({ current: undefined }), useCallback: (fn) => fn, Fragment: 'fragment' }
  const require = (name) => name === 'react' ? react : { createRoot: () => ({ render() {}, unmount() {} }) }
  const window = { innerWidth: 1200, innerHeight: 900, __ModuleLoader__: { load: (value) => (define = value) } }
  const run = new Function('window', 'document', 'require', source)
  run(window, undefined, require)
  assert.ok(define !== null, '模块必须自注册')
  return { tests: define.factory(require).__testing }
}
const baseState = (patch = {}) => ({ corrupted: false, selection: 'run-1', selectionKind: 'record', clearedView: false, cleared: true, state: 'failed-beforeRun', loading: false, readFailure: null, loaded: { lines: [] }, ...patch })

async function withFixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life47-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(workspace, { recursive: true })
  const ledger = { configs: [{ configId: CONFIG_ID, label: 'life47', command: process.execPath, args: ['-e', 'console.log("life47-main")'], options: { cwd: workspace, env: {} }, order: 0, group: null, hidden: false }], beforeRead: null }
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: async () => {
      await ledger.beforeRead?.()
      return { ok: true, configs: ledger.configs, groups: [] }
    },
  })
  try {
    await service.init()
    return await fn({ service, workspace, dataDir, ledger })
  } finally {
    await service.shutdown()
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

test('ACC-LIFE-47 两种来源的 cleared 与日志区显示', async () => {
  const { tests } = await loadClient()
  // 来源一(新建记录):清空点检查失败——没过清空点,新建记录 cleared 仍为假,日志区「尚无输出」
  await withFixture(async ({ service, workspace, ledger }) => {
    // 在 start 的准入读完之后、队列推进读账本之前把配置抽走
    let removed = false
    ledger.beforeRead = async () => {
      if (removed) return
      // start 的准入读取尚未走到这一步之前不抽走;队列推进读账本时 state 已是 queued
      const record = service.list().find((row) => row.configId === CONFIG_ID)
      if (record?.state !== 'queued') return
      removed = true
      ledger.beforeRead = null
      ledger.configs = []
    }
    const started = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const state = await waitTerminal(service, started.runId)
    assert.equal(state, 'failed-beforeRun')
    const record = service.recordOf(started.runId)
    assert.equal(record.failureStage, '清空点')
    assert.equal(record.cleared, false, '来源一:新建记录 cleared 仍为假')
    const mode = tests.displayModeOf(baseState({ cleared: record.cleared, state: record.state }))
    assert.equal(mode.mode, '尚无输出')
  })

  // 来源一(复用记录):清空点检查失败不改变 cleared,保持上一代真,日志区照常显示上一轮日志
  await withFixture(async ({ service, workspace, ledger }) => {
    // 第一轮正常跑到已确认终态,清空点检查失败测试的是复用记录被再次受理前的排队
    const first = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(await waitTerminal(service, first.runId), 'exited')
    const prior = service.recordOf(first.runId)
    // 清空点检查失败:轮到推进读账本时把配置抽走(同 life70 的钩子)
    ledger.beforeRead = async () => {
      if (service.store.byConfigId(CONFIG_ID, workspace)?.state !== 'queued') return
      ledger.beforeRead = null
      ledger.configs = []
    }
    const started = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const state = await waitTerminal(service, started.runId)
    assert.equal(state, 'failed-beforeRun')
    const record = service.recordOf(started.runId)
    assert.equal(record.failureStage, '清空点')
    assert.equal(record.cleared, prior.cleared, '来源一:检查失败不改变 cleared(复用记录保持上一代真)')
    const mode = tests.displayModeOf(baseState({ cleared: record.cleared, state: record.state }))
    assert.equal(mode.mode, '日志内容', '复用记录上一代 cleared 保持真:日志区照常显示上一轮日志')
  })

  // 来源二:beforeRun 执行中途失败——已过清空点,cleared 为真,日志区显示已产生输出
  await withFixture(async ({ service, workspace, ledger }) => {
    ledger.configs[0] = { ...ledger.configs[0], hooks: [{kind:'script', command:'cmd-that-fails'}] }
    const started = await service.start({ configId: CONFIG_ID, workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const state = await waitTerminal(service, started.runId)
    assert.equal(state, 'failed-beforeRun')
    const record = service.recordOf(started.runId)
    assert.equal(record.failureStage, 'beforeRun')
    assert.equal(record.cleared, true, '来源二:执行中途失败已过清空点 cleared 为真')
    const mode = tests.displayModeOf(baseState({ cleared: record.cleared, state: record.state }))
    assert.equal(mode.mode, '日志内容')
  })
})
