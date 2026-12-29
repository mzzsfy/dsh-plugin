// ACC-LIST-30(r24 L35/L163):配置显示名称一律取对账之后的结果。
//
// Given 一个真实临时工作区(.vscode/dsh-tasks.json + .vscode/tasks.json),
//      When 用户在 VS Code 里给 DSH 任务改名/对调名字,再走真实读取链(store.read → 面板 /scan → DOM),
//      Then 面板行与详情区显示的名字取对账后的结果,日志区不再显示标题;
//      且任务未写盘(补充文件仍是旧名)时,任务文件原样保留,不偷写。
//
// 支路 A：原名消失，只提示可重建；异名任务仍属用户。
// 支路 B：两条任务内容互换，名称与配置 ID 不变。
// 支路 C(未写盘边界):读取不写盘,两条任务原样,DSH 副本仍是旧名。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WS_A, SESSION_A, loadPlugin } from './helpers/panel-harness.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const SUPPLEMENT_NAME = 'dsh-tasks.json'
const TASKS_NAME = 'tasks.json'

// 真实临时工作区:三配置一条分组,一条隐藏,两条记录(一条运行中挂 c-gamma、一条已停止)
const ledgerWith = (configs, groups = [{ name: '服务', collapsed: false, lastOrder: null, createdSeq: 0 }]) => ({
  version: 1,
  txn: { seq: 3, state: 'committed', tasksDigest: 'd', configsDigest: 'd' },
  retiredIds: [],
  groups,
  configs,
})
const taskText = (tasks) => `${JSON.stringify({ version: '2.0.0', tasks }, null, 2)}\n`

// 磁盘账本配置(A 面)与 tasks.json 任务(C 面)
const diskConfig = (configId, label, args, patch = {}) => ({
  configId,
  label,
  task: { taskLabel: label, command: 'echo', args },
  order: patch.order ?? 0,
  ...(patch.group !== undefined ? { group: patch.group } : {}),
  ...(patch.hidden === true ? { hidden: true } : {}),
})
const processTask = (label, args) => ({ label, type: 'process', command: 'echo', args, options: {} })

// 组一个真实临时工作区 + workspaceStore(store.read 走生产代码,自管生命周期)
async function makeWorkspace({ ledger, tasks }) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-list30-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await writeFile(join(workspace, '.vscode', SUPPLEMENT_NAME), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await writeFile(join(workspace, '.vscode', TASKS_NAME), taskText(tasks), 'utf8')
  const store = createWorkspaceStore({
    dataDir: dir,
    settingsStore: { read: async () => ({ ok: true, settings: { targets: [], sdks: [] } }) },
  })
  return {
    dir,
    workspace,
    store,
    async close() {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    },
    async supplementJson() {
      return JSON.parse(await readFile(join(workspace, '.vscode', SUPPLEMENT_NAME), 'utf8'))
    },
    async tasksJson() {
      return JSON.parse(await readFile(join(workspace, '.vscode', TASKS_NAME), 'utf8'))
    },
  }
}

// 面板夹具:真实读盘完成前不会出现配置行，不用固定刷新次数猜测读盘耗时。
function panelRoutes({ workspace, store, runs }) {
  return ({ path }) => {
    if (path === '/scan') return store.read(workspace)
    if (path === '/runs') return { ok: true, runs }
    return { ok: true }
  }
}

async function openPanel(t, plugin, id) {
  t.after(() => plugin.dispose())
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await t.waitFor(async () => {
    await plugin.refresh()
    assert.notEqual(rowLabelOf(plugin.document, id), null, '等待读盘后的配置行')
  }, { timeout: 15 * 1000 })
}

const rowLabelOf = (document, configId) =>
  document.querySelector(`[data-config-id="${configId}"] .rd-row__label`)?.textContent ?? null
const detailItem = (document, key) => document.querySelector(`.rd-log-tail [data-item="${key}"]`)?.textContent ?? null

test('ACC-LIST-30 支路A:原名消失后，面板保留原名，详情提示缺失可重建', async (t) => {
  const ws = await makeWorkspace({
    ledger: ledgerWith([
      diskConfig('c-alpha', 'Alpha', ['a'], { order: 1000, group: '服务' }),
      diskConfig('c-beta', 'Beta', ['b'], { order: 2000, hidden: true }),
      diskConfig('c-gamma', 'Gamma', ['g'], { order: 3000 }),
    ]),
    tasks: [
      processTask('Alpha', ['a']),
      processTask('Beta', ['b']),
      processTask('G2', ['g']),
    ],
  })
  t.after(() => ws.close())

  const read = await ws.store.read(ws.workspace)
  assert.equal(read.ok, true, `读取应成功:${JSON.stringify({ reason: read.reason, detail: read.detail })}`)
  assert.deepEqual(read.unownedTasks, ['G2'])
  assert.deepEqual(read.notes, [{ type: 'rebuilt', configId: 'c-gamma', label: 'Gamma' }])
  const gamma = read.configs.find((config) => config.configId === 'c-gamma')
  assert.ok(gamma !== undefined, 'c-gamma 应在快照里')
  assert.equal(gamma.label, 'Gamma')
  assert.equal(gamma.taskLabel, 'Gamma')

  // 面板 DOM:行名与详情名字行取对账后的名字,日志标题已移除
  const plugin = await loadPlugin({
    sessions: { byId: { [SESSION_A]: { id: SESSION_A, retainedBy: { mainView: 1 } } } },
    workspaces: { items: [WS_A], state: 'ready', phase: 'ready', archivedSessionIds: [], pinnedSessionIds: [] },
    routes: panelRoutes({ workspace: ws.workspace, store: ws.store, runs: [
      { runId: 'r-g', configId: 'c-gamma', workspace: '/work/a', state: 'running', runSeq: 1, cleared: true, logPath: join(ws.workspace, 'g.log') },
      { runId: 'r-a', configId: 'c-alpha', workspace: '/work/a', state: 'stopped', runSeq: 2, cleared: true },
    ] }),
  })
  await openPanel(t, plugin, 'c-gamma')

  assert.ok(plugin.calls.some((call) => call.path === '/scan'), '面板应已发起读取')
  assert.equal(rowLabelOf(plugin.document, 'c-gamma'), 'Gamma')
  assert.equal(rowLabelOf(plugin.document, 'c-alpha'), 'Alpha', '未受对账影响的行保持原名')

  const row = plugin.document.querySelector('[data-config-id="c-gamma"]')
  await plugin.click(row)
  assert.equal(plugin.document.querySelector('.rd-logbar__title'), null, '日志标题已移除')
  assert.match(detailItem(plugin.document, 'note-rebuilt'), /Gamma.*缺失.*保存.*重建/)

  // 未写盘边界:读取不落盘,补充文件里 c-gamma 仍是旧 label
  const diskAfter = await ws.supplementJson()
  const gammaOnDisk = diskAfter.configs.find((config) => config.configId === 'c-gamma')
  assert.equal(gammaOnDisk.label, 'Gamma', '对账增量未落盘,补充文件仍是旧名')
  const tasksOnDisk = await ws.tasksJson()
  assert.deepEqual(tasksOnDisk.tasks.map((task) => task.label), ['Alpha', 'Beta', 'G2'], '读取不重写任务文件')
})

test('ACC-LIST-30 支路B:两条任务内容互换后，面板行名不交换，任务文件原样', async (t) => {
  const ws = await makeWorkspace({
    ledger: ledgerWith(
      [
        diskConfig('c-a', 'A', ['a'], { order: 1000 }),
        diskConfig('c-b', 'B', ['b'], { order: 2000 }),
      ],
      [],
    ),
    tasks: [
      processTask('A', ['b']),
      processTask('B', ['a']),
    ],
  })
  t.after(() => ws.close())

  const read = await ws.store.read(ws.workspace)
  assert.equal(read.ok, true)
  assert.deepEqual(read.notes.map(note => note.type), ['command-changed', 'command-changed'])
  assert.deepEqual(read.configs.map(config => [config.configId, config.label, config.args]), [['c-a', 'A', ['b']], ['c-b', 'B', ['a']]])

  const plugin = await loadPlugin({
    sessions: { byId: { [SESSION_A]: { id: SESSION_A, retainedBy: { mainView: 1 } } } },
    workspaces: { items: [WS_A], state: 'ready', phase: 'ready', archivedSessionIds: [], pinnedSessionIds: [] },
    routes: panelRoutes({ workspace: ws.workspace, store: ws.store, runs: [] }),
  })
  await openPanel(t, plugin, 'c-a')

  assert.equal(rowLabelOf(plugin.document, 'c-a'), 'A')
  assert.equal(rowLabelOf(plugin.document, 'c-b'), 'B')

  const diskAfter = await ws.supplementJson()
  const labelsOnDisk = diskAfter.configs.map((config) => config.label)
  assert.deepEqual(labelsOnDisk, ['A', 'B'], '对账增量未落盘,补充文件仍是旧名')
  const tasksOnDisk = await ws.tasksJson()
  assert.deepEqual(tasksOnDisk.tasks.map((task) => task.label), ['A', 'B'], '读取不重写任务文件')
})

test('ACC-LIST-30 支路C(基线):无对账改动的读取不改显示名、不写任何文件', async (t) => {
  const ws = await makeWorkspace({
    ledger: ledgerWith([
      diskConfig('c-a', 'A', ['a'], { order: 1000, group: '服务' }),
    ]),
    tasks: [processTask('A', ['a'])],
  })
  t.after(() => ws.close())

  const read = await ws.store.read(ws.workspace)
  assert.equal(read.ok, true)
  assert.deepEqual(read.notes ?? [], [], '一致时没有对账增量')
  const a = read.configs.find((config) => config.configId === 'c-a')
  assert.equal(a.label, 'A')
  assert.equal(a.taskLabel, 'A')

  const plugin = await loadPlugin({
    sessions: { byId: { [SESSION_A]: { id: SESSION_A, retainedBy: { mainView: 1 } } } },
    workspaces: { items: [WS_A], state: 'ready', phase: 'ready', archivedSessionIds: [], sessionIds: [], pinnedSessionIds: [] },
    routes: panelRoutes({ workspace: ws.workspace, store: ws.store, runs: [] }),
  })
  await openPanel(t, plugin, 'c-a')

  assert.equal(rowLabelOf(plugin.document, 'c-a'), 'A')
  const diskAfter = await ws.supplementJson()
  assert.equal(diskAfter.configs[0].label, 'A')
})
