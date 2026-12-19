// ACC-LIST-30(r24 L35/L163):配置显示名称一律取对账之后的结果。
//
// Given 一个真实临时工作区(.vscode/dsh-tasks.json + .vscode/tasks.json),
//      When 用户在 VS Code 里给 DSH 任务改名/对调名字,再走真实读取链(store.read → 面板 /scan → DOM),
//      Then 面板行、日志标题与详情区显示的名字取对账后的结果;
//      且任务未写盘(补充文件仍是旧名)时,任务文件原样保留,不偷写。
//
// 支路 A(认领改名):C-gamma 的任务被改名 G2(旧名空出,digest 相等)。
//   需求 L163 第 2 行:认领该任务,把 label 同步为新名字;面板行与详情用 G2。
// 支路 B(互换名称):c-a 与 c-b 的两条任务内容互换,L156 第 5 行:当场互换 label。
//   面板行名 A→B、B→A;对账增量未落盘,磁盘补充文件仍是旧名。
// 支路 C(未写盘边界):读取不写盘,两条任务原样,DSH 副本仍是旧名。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WS_A, SESSION_A, loadPlugin, scanOf } from './helpers/panel-harness.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const MIGRATED = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }

const SUPPLEMENT_NAME = 'dsh-tasks.json'
const TASKS_NAME = 'tasks.json'

// 真实临时工作区:三配置一条分组,一条隐藏,两条记录(一条运行中挂 c-gamma、一条已停止)
const ledgerWith = (configs, groups = [{ name: '服务', collapsed: false, lastOrder: null, createdSeq: 0 }]) => ({
  version: 1,
  txn: { seq: 3, state: 'committed', tasksDigest: 'd', configsDigest: 'd' },
  migration: MIGRATED,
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

// 面板夹具:WS_A 的读取路由挂真实 store.read,记录 /scan 请求是否真的发到它
function panelRoutes({ workspace, store, runs }) {
  let scanToStore = 0
  const routes = ({ path }) => {
    if (path === '/scan') {
      scanToStore += 1
      return store.read(workspace)
    }
    if (path === '/runs') return { ok: true, runs }
    return { ok: true }
  }
  routes.scanToStore = () => scanToStore
  return routes
}

const rowLabelOf = (document, configId) =>
  document.querySelector(`[data-config-id="${configId}"] .rd-row__label`)?.textContent ?? null
const logTitle = (document) => document.querySelector('.rd-logbar__title')?.textContent ?? null
const detailItem = (document, key) => document.querySelector(`.rd-log-tail [data-item="${key}"]`)?.textContent ?? null

test('ACC-LIST-30 支路A:用户把任务改名后,真实读取链认领并让面板行与详情显示新名', async (t) => {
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

  // 服务端一次读取:改名被认领(renamed),面板/详情要的名字在 configs[].label
  const read = await ws.store.read(ws.workspace)
  assert.equal(read.ok, true, `读取应成功:${JSON.stringify({ reason: read.reason, detail: read.detail })}`)
  const renamedNote = (read.notes ?? []).find((note) => note.type === 'renamed' && note.configId === 'c-gamma')
  assert.ok(renamedNote !== undefined, `应产出 renamed 增量:${JSON.stringify(read.notes ?? [])}`)
  assert.equal(renamedNote.from, 'Gamma')
  assert.equal(renamedNote.to, 'G2')
  const gamma = read.configs.find((config) => config.configId === 'c-gamma')
  assert.ok(gamma !== undefined, 'c-gamma 应在快照里')
  assert.equal(gamma.label, 'G2', 'configs[].label 应已同步为新名(显示名的出处)')
  assert.equal(gamma.taskLabel, 'G2', 'taskLabel 应指向新名')

  // 面板 DOM:行名、日志标题、详情名字行都取对账后的名字
  const plugin = await loadPlugin({
    sessions: { byId: { [SESSION_A]: { id: SESSION_A, retainedBy: { mainView: 1 } } } },
    workspaces: { items: [WS_A], state: 'ready', phase: 'ready', archivedSessionIds: [], pinnedSessionIds: [] },
    routes: panelRoutes({ workspace: ws.workspace, store: ws.store, runs: [
      { runId: 'r-g', configId: 'c-gamma', workspace: '/work/a', state: 'running', runSeq: 1, cleared: true, logPath: join(ws.workspace, 'g.log') },
      { runId: 'r-a', configId: 'c-alpha', workspace: '/work/a', state: 'stopped', runSeq: 2, cleared: true },
    ] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  assert.ok(plugin.calls.some((call) => call.path === '/scan'), '面板应已发起读取')
  assert.equal(rowLabelOf(plugin.document, 'c-gamma'), 'G2', '面板行显示名应取对账后的新名')
  assert.equal(rowLabelOf(plugin.document, 'c-alpha'), 'Alpha', '未受对账影响的行保持原名')

  // 选中改名那行:标题与详情用对账后的名字。详情的名字/徽章行在面板装配时被裁掉
  // (client.js 组装 logTail 时过滤 'name'),改名证据落在详情的 note-renamed 一行
  const row = plugin.document.querySelector('[data-config-id="c-gamma"]')
  await plugin.click(row)
  assert.match(logTitle(plugin.document), /G2/, '日志标题的配置段应是对账后的新名')
  assert.equal(detailItem(plugin.document, 'note-renamed'), '任务 Gamma 已改名为 G2', '详情应带改名提示')

  // 未写盘边界:读取不落盘,补充文件里 c-gamma 仍是旧 label
  const diskAfter = await ws.supplementJson()
  const gammaOnDisk = diskAfter.configs.find((config) => config.configId === 'c-gamma')
  assert.equal(gammaOnDisk.label, 'Gamma', '对账增量未落盘,补充文件仍是旧名')
  const tasksOnDisk = await ws.tasksJson()
  assert.deepEqual(tasksOnDisk.tasks.map((task) => task.label), ['Alpha', 'Beta', 'G2'], '读取不重写任务文件')
})

test('ACC-LIST-30 支路B:两条任务内容互换后,面板行名按对账互换;磁盘仍是旧名,任务文件原样', async (t) => {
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
  const swapped = (read.notes ?? []).find((note) => note.type === 'swapped')
  assert.ok(swapped !== undefined, `应产出 swapped 增量:${JSON.stringify(read.notes ?? [])}`)
  const byId = new Map(read.configs.map((config) => [config.configId, config]))
  assert.equal(byId.get('c-a').label, 'B', '互换后 c-a 显示名取 B')
  assert.equal(byId.get('c-b').label, 'A', '互换后 c-b 显示名取 A')

  const plugin = await loadPlugin({
    sessions: { byId: { [SESSION_A]: { id: SESSION_A, retainedBy: { mainView: 1 } } } },
    workspaces: { items: [WS_A], state: 'ready', phase: 'ready', archivedSessionIds: [], pinnedSessionIds: [] },
    routes: panelRoutes({ workspace: ws.workspace, store: ws.store, runs: [] }),
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  assert.equal(rowLabelOf(plugin.document, 'c-a'), 'B', '面板行 c-a 显示名应是对账后的 B')
  assert.equal(rowLabelOf(plugin.document, 'c-b'), 'A', '面板行 c-b 显示名应是对账后的 A')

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
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))

  assert.equal(rowLabelOf(plugin.document, 'c-a'), 'A')
  const diskAfter = await ws.supplementJson()
  assert.equal(diskAfter.configs[0].label, 'A')
})
