// 配置编辑器的投影与路由集成:覆盖写回、覆盖后不被用户任务替换、编辑期删除、
// HTTP 路由的字段校验与校验顺序。用真实临时工作区跑。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { rewriteTasks, rebuildTasksFile } from '../src/lib/config-projection.mjs'
import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { apply } from '../src/index.js'
import { parseTasksText } from '../src/lib/jsonc.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { editDraft, openConfigEditor, submitDuplicate, submitSave, switchDraft } from '../src/client-editor.js'
import { afterDuplicate, SAVE_ACTION } from '../src/editor-page.js'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const tasksText = (...tasks) => `${JSON.stringify({ version: '2.0.0', tasks }, null, 2)}\n`
const task = (label, command = 'node', args = []) => ({ label, type: 'process', command, args })

const withWorkspace = async (fn, options = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-proj-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  if (options.tasks !== undefined) await writeFile(join(workspace, '.vscode', 'tasks.json'), options.tasks, 'utf8')
  if (options.supplement !== undefined) await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), options.supplement, 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: async () => ({
      ok: true,
      settings: {
        targets: [{ targetId: 't-local', type: 'local', sdkId: 'sdk-1', name: '本机' }],
        sdks: [{ sdkId: 'sdk-1', type: 'node' }],
      },
    }),
    orphanIds: () => new Set(options.orphans ?? []),
  })
  try {
    return await fn({ editor, workspace })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const configOf = (over = {}) => ({
  label: 'svc',
  command: 'node',
  args: ['server.js'],
  options: { cwd: null, env: {} },
  targetId: 't-local',
  ...over,
})

const readTasks = async (workspace) => JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
const readLedger = async (workspace) => JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))

// 全局设置里目标 ID 由 DSH 归一化分配,不认夹具里写的那串
const targetIdOf = async (call) => {
  const body = await call('/targets')
  assert.equal(body.ok, true, JSON.stringify(body))
  assert.ok(body.targets.length > 0, '夹具的全局设置里要有一个目标')
  return body.targets[0].targetId
}

// ---------- 投影 ----------

test('投影:就地替换任务块,用户任务的字节一个不动', () => {
  const source = `{
  // 手写注释
  "version": "2.0.0",
  "tasks": [
    { "label": "用户任务", "type": "shell", "command": "echo hi" },
    {
      "label": "svc",
      "type": "process",
      "command": "node",
      "args": ["old.js"]
    }
  ]
}
`
  const result = rewriteTasks(source, {
    newBlocks: new Map([['svc', { label: 'svc', command: 'node', args: ['new.js'], options: {} }]]),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.ok(result.text.includes('// 手写注释'), '注释要原样保留')
  assert.ok(result.text.includes('{ "label": "用户任务", "type": "shell", "command": "echo hi" }'), '用户任务原样')
  const parsed = parseTasksText(result.text)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.value.tasks[1].args, ['new.js'])
})

test('投影:删除任务时连带逗号,JSON 仍然合法', () => {
  const source = tasksText(task('A'), task('B'), task('C'))
  const result = rewriteTasks(source, { newBlocks: new Map(), remove: new Set(['B']) })
  assert.equal(result.ok, true)
  const parsed = parseTasksText(result.text)
  assert.equal(parsed.ok, true, '删完必须还是合法 JSON')
  assert.deepEqual(parsed.value.tasks.map((item) => item.label), ['A', 'C'])
})

test('投影:新任务按顺序追加到数组末尾,已有块不重排', () => {
  const source = tasksText(task('用户任务'), task('svc'))
  const result = rewriteTasks(source, {
    newBlocks: new Map(),
    pending: [
      { label: 'x', task: { label: 'x', command: 'node', args: [] } },
      { label: 'y', task: { label: 'y', command: 'node', args: [] } },
    ],
  })
  assert.equal(result.ok, true)
  const parsed = parseTasksText(result.text)
  assert.deepEqual(parsed.value.tasks.map((item) => item.label), ['用户任务', 'svc', 'x', 'y'])
})

test('投影:名字被用户任务占用的,即使落在 newBlocks 里也不替换', () => {
  const source = tasksText(task('svc', 'user-command'))
  const result = rewriteTasks(source, {
    newBlocks: new Map([['svc', { label: 'svc', command: 'node', args: [] }]]),
    keepNames: new Set(['svc']),
  })
  assert.equal(result.ok, true)
  const parsed = parseTasksText(result.text)
  assert.equal(parsed.value.tasks[0].command, 'user-command')
})

test('投影:DSH 任务手工加的 dependsOn 在下一次保存时被移除,其余未声明字段保留(r24 L130)', () => {
  const source = tasksText(
    { label: 'svc', type: 'process', command: 'node', args: [], dependsOn: ['其它'], problemMatcher: 'keep-me' },
    { label: '用户任务', type: 'shell', command: 'echo', dependsOn: ['用户自己的'] },
  )
  const result = rewriteTasks(source, {
    newBlocks: new Map([['svc', { label: 'svc', command: 'node', args: [], options: {} }]]),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  const parsed = parseTasksText(result.text)
  assert.equal(parsed.ok, true)
  assert.equal('dependsOn' in parsed.value.tasks[0], false, 'DSH 任务的 dependsOn 必须被移除')
  assert.equal(parsed.value.tasks[0].problemMatcher, 'keep-me', '其它未声明字段原样保留')
  assert.deepEqual(parsed.value.tasks[1].dependsOn, ['用户自己的'], '用户任务的 dependsOn 不归 DSH 管')
})

test('投影:重建任务文件按账本顺序写入,顶层带 version', () => {
  const text = rebuildTasksFile([
    { label: 'A', command: 'node', args: [], options: { cwd: null, env: {} } },
    { label: 'B', command: 'node', args: [], options: { cwd: null, env: {} } },
  ])
  const parsed = parseTasksText(text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.version, '2.0.0')
  assert.deepEqual(parsed.value.tasks.map((item) => item.label), ['A', 'B'])
})

// ---------- 覆盖 ----------

test('覆盖:丢弃外部改动,用户任务原样保留,期间新增的用户任务不丢', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
      assert.equal(created.ok, true)
      const opened = await editor.openEditor()
      assert.equal(opened.ok, true)

      // 编辑器开着的时候:Agent 改了 DSH 任务的命令,用户又在 VS Code 里加了一条自己的任务
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const raw = await readTasks(workspace)
      raw.tasks.push(task('新加的用户任务', 'echo'))
      raw.tasks.find((item) => item.label === 'svc').command = 'agent-command'
      await writeFile(tasksPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')

      const checked = await editor.recheck({ base: opened.base })
      assert.equal(checked.changed, true, 'DSH 任务被改了要看到横幅')

      const saved = await editor.saveConfiguration({
        configuration: { ...opened.configs[0], hidden: true },
        mode: 'update',
        base: { ledger: checked.ledger, tasks: checked.tasks },
        overwrite: true,
      })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      assert.equal(saved.discardedExternal, true)

      const after = await readTasks(workspace)
      const labels = after.tasks.map((item) => item.label)
      assert.ok(labels.includes('新加的用户任务'), '期间新增的用户任务不能被丢掉')
      // 覆盖就是按草稿写回:磁盘上这条任务的内容回到草稿的值
      assert.equal(after.tasks.find((item) => item.label === 'svc').command, 'node', 'DSH 任务被草稿覆盖')
    },
    { tasks: tasksText(task('用户任务', 'echo')) },
  )
})

test('覆盖:磁盘有语法错误时无法确认用户内容，拒绝覆盖且保留原文', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
      assert.equal(created.ok, true)
      const opened = await editor.openEditor()
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      await writeFile(tasksPath, '{ "tasks": [ { "label": "svc" ', 'utf8')
      const saved = await editor.saveConfiguration({
        configuration: { ...opened.configs[0], label: 'svc2' },
        mode: 'update',
        base: opened.base,
        overwrite: true,
      })
      assert.equal(saved.ok, false)
      assert.equal(saved.reason, 'syntax-error')
      assert.equal(await readFile(tasksPath, 'utf8'), '{ "tasks": [ { "label": "svc" ')
    },
  )
})

test('覆盖:名字已被用户任务占用的 DSH 任务不替换,并在保存结果里列出', async () => {
    await withWorkspace(async ({ editor, workspace }) => {
      const a = await editor.saveConfiguration({ configuration: configOf({ label: 'A' }), mode: 'create' })
      const b = await editor.saveConfiguration({ configuration: configOf({ label: 'B' }), mode: 'create' })
      assert.equal(a.ok && b.ok, true)
    const opened = await editor.openEditor()
    // 用户把自己的任务改名成 B:这个名字现在被用户任务占着
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    const raw = await readTasks(workspace)
    const target = raw.tasks.find((item) => item.label === 'B')
    target.label = 'B'
    target.command = 'user-replaced'
    raw.tasks.push({ label: '临时', type: 'shell', command: 'echo' })
    await writeFile(tasksPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')

    const checked = await editor.recheck({ base: opened.base })
    const saved = await editor.saveConfiguration({
      configuration: { ...opened.configs.find((item) => item.label === 'A'), hidden: true },
      mode: 'update',
      base: { ledger: checked.ledger, tasks: checked.tasks },
      overwrite: true,
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    // 只有「A」是本次写回的:它按草稿写回,不算被占用。
    // 「B」的内容被用户改过、认不出是 DSH 任务,保留不替换并在结果里点名
    assert.deepEqual(saved.notReplaced, ['B'], '被占用的任务名要列出来')
    const after = await readTasks(workspace)
    assert.equal(after.tasks.find((item) => item.label === 'B').command, 'user-replaced', '用户任务不被替换')
  })
})

test('覆盖:编辑器里改名后覆盖不残留旧名任务', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const created = await editor.saveConfiguration({ configuration: configOf({ label: 'svc' }), mode: 'create' })
      assert.equal(created.ok, true, JSON.stringify(created))
      const opened = await editor.openEditor()
      assert.equal(opened.ok, true)
      // 编辑期间外部加了用户任务(冲突来源);被改名的那条 DSH 任务自身没有被外部改过
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const raw = await readTasks(workspace)
      raw.tasks.push(task('外部新增的用户任务', 'echo'))
      await writeFile(tasksPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
      const saved = await editor.saveConfiguration({
        configuration: { ...opened.configs[0], label: 'svc-new' },
        mode: 'update',
        base: opened.base,
        overwrite: true,
      })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      const after = await readTasks(workspace)
      const dshLabels = after.tasks.map((item) => item.label)
      assert.equal(dshLabels.includes('svc'), false, '旧名任务不残留')
      assert.equal(dshLabels.includes('svc-new'), true, '新名任务在')
      assert.equal(dshLabels.includes('外部新增的用户任务'), true, '外部新增的用户任务不丢')
      const ledger = await readLedger(workspace)
      assert.equal(ledger.configs.find((item) => item.configId === created.configId).label, 'svc-new')
    },
    { tasks: tasksText(task('用户任务', 'echo')) },
  )
})

// ---------- 删除与孤儿 ----------

test('编辑期被别处删除:保存返回 config/not-found,另存为能建出新配置', async () => {
  await withWorkspace(async ({ editor }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    const deleted = await editor.deleteConfiguration({ configId: created.configId })
    assert.equal(deleted.ok, true)
    const notFound = await editor.saveConfiguration({
      configuration: configOf({ configId: created.configId }),
      mode: 'update',
    })
    assert.equal(notFound.code, 'config/not-found')
    const savedAs = await editor.saveConfiguration({
      configuration: configOf({ label: 'svc' }),
      mode: 'save-as',
      missingConfigId: created.configId,
    })
    assert.equal(savedAs.ok, true, JSON.stringify(savedAs))
    assert.notEqual(savedAs.configId, created.configId)
  })
})

test('孤儿记录占用的 configId 不能用来新建', async () => {
  await withWorkspace(
    async ({ editor }) => {
      const result = await editor.saveConfiguration({ configuration: configOf({ configId: 'gone' }), mode: 'create' })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/invalid')
      assert.equal(result.reason, 'orphan-record-exists')
      assert.equal(result.parameter, 'configId')
    },
    { orphans: ['gone'] },
  )
})

test('expectedRevision 与磁盘对不上时返回 config/conflict', async () => {
  await withWorkspace(async ({ editor }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    const stale = await editor.saveConfiguration({
      configuration: configOf({ configId: created.configId, label: 'svc' }),
      mode: 'update',
      expectedRevision: created.revision + 10,
    })
    assert.equal(stale.code, 'config/conflict')
    assert.equal(typeof stale.revision, 'number')
  })
})

test('删除配置同时把 configId 记进退役集,任务从文件里消失', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    await editor.deleteConfiguration({ configId: created.configId })
    const ledger = await readLedger(workspace)
    assert.deepEqual(ledger.configs, [])
    assert.ok(ledger.retiredIds.includes(created.configId))
    const tasks = await readTasks(workspace)
    assert.equal(tasks.tasks.some((item) => item.label === 'svc'), false)
  })
})

// ---------- HTTP 路由 ----------

const withHttp = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-editor-http-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await writeFile(join(workspace, '.vscode', 'tasks.json'), tasksText(task('用户任务', 'echo')), 'utf8')
  const dataDir = join(dir, 'data')
  // 全局设置:一个本机目标 + 它的 SDK。目标 ID 由 DSH 归一化分配,所以走 store 写,
  // 手写 settings.json 里的 ID 会被改写,和配置里的 targetId 对不上
  await mkdir(dataDir, { recursive: true })
  const settings = createSettingsStore({ dataDir })
  await settings.upsertTargets([{ targetId: 't-local', type: 'local', sdkId: 'sdk-1', name: '本机' }])
  await settings.upsertSdks([{ sdkId: 'sdk-1', type: 'node' }])
  const registrations = []
  const subprocess = createFakeSubprocess()
  const registry = {
    async list() {
      return [{ workspaceId: 'ws-1', path: workspace, sessionIds: ['s-1'] }]
    },
    async get(id) {
      return id === 'ws-1' ? { workspaceId: 'ws-1', path: workspace, sessionIds: ['s-1'] } : null
    },
  }
  const ctx = {
    get: (key) => {
      if (key === 'webServer') {
        return {
          register(spec) {
            registrations.push(spec)
            return () => {}
          },
        }
      }
      if (key === 'subprocess') return subprocess
      if (key === 'workspaceRegistry') return registry
      return undefined
    },
  }
  const dispose = await apply(ctx, { dataDir, workspace })
  const server = createServer((req, res) => {
    const reg = registrations.find((item) => (req.url ?? '').startsWith(item.path))
    if (reg === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    void reg.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/dsh-run-dashboard`
  const call = async (path, init) => {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-1', ...(init?.headers ?? {}) },
    })
    return response.json()
  }
  try {
    return await fn({ call, workspace, base, dataDir })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    // 先让服务的收尾落盘(unsubscribe 触发的 persist 等)跑完再删目录:
    // 删早了会与进行中的写入抢同一批路径,落盘侧拿到 ENOENT
    await dispose()
    await new Promise((resolve) => setTimeout(resolve, 100))
    for (let i = 0; i < 20; i += 1) {
      try {
        await rm(dir, { recursive: true, force: true })
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  }
}

test('路由:GET /editor 给出配置、目标与基准', async () => {
  await withHttp(async ({ call }) => {
    const targetId = await targetIdOf(call)
    const body = await call('/editor')
    assert.equal(body.ok, true, JSON.stringify(body))
    assert.equal(typeof body.base, 'object')
    assert.deepEqual(body.configs, [])
    assert.equal(body.writable, true)
    assert.ok(Array.isArray(body.targets))
    assert.ok(Array.isArray(body.unownedTasks))
  })
})

test('路由:POST /editor/save 缺 configuration 时返回 config/invalid 且带 parameter', async () => {
  await withHttp(async ({ call }) => {
    const targetId = await targetIdOf(call)
    const body = await call('/editor/save', { method: 'POST', body: JSON.stringify({ mode: 'create' }) })
    assert.equal(body.ok, false)
    assert.equal(body.code, 'config/invalid')
    assert.equal(body.parameter, 'configuration')
    const badMode = await call('/editor/save', {
      method: 'POST',
      body: JSON.stringify({ mode: 'nope', configuration: configOf({ targetId }) }),
    })
    assert.equal(badMode.parameter, 'mode')
  })
})

test('路由:新建之后 scan 读得到,配置尚无记录由选择规则决定', async () => {
  await withHttp(async ({ call }) => {
    const targetId = await targetIdOf(call)
    const saved = await call('/editor/save', {
      method: 'POST',
      body: JSON.stringify({ mode: 'create', configuration: configOf({ targetId }) }),
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.equal(typeof saved.configId, 'string')
    const scan = await call('/scan')
    assert.equal(scan.ok, true, JSON.stringify(scan))
    assert.equal(scan.configs.length, 1)
    assert.equal(scan.configs[0].label, 'svc')
    // /scan 给的是账本里的配置原样:可运行性由面板按目标与 SDK 自己算
    assert.equal(scan.configs[0].targetId, targetId, '目标写进去了')
    assert.equal(scan.configs[0].taskLabel, 'svc', '任务名跟着 label')
    assert.equal(scan.runs.length, 0)
  })
})

test('路由:/tasks/rebuild 未确认时拒绝并返回 confirm-required', async () => {
  await withHttp(async ({ call }) => {
    const targetId = await targetIdOf(call)
    const body = await call('/tasks/rebuild', { method: 'POST', body: '{}' })
    assert.equal(body.ok, false)
    assert.equal(body.code, 'config/invalid')
    assert.equal(body.reason, 'confirm-required')
    // 任务文件还在,没被写
    const present = await call('/tasks/rebuild', { method: 'POST', body: JSON.stringify({ confirm: true }) })
    assert.equal(present.ok, false)
    assert.equal(present.reason, 'tasks-file-present')
  })
})

async function openSavedConfig(request) {
  const created = await request('/editor/save', {
    method: 'POST', body: JSON.stringify({ mode: 'create', configuration: configOf({ targetId: null }) }),
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  const opened = await openConfigEditor({ request, entry: 'manage', configId: created.configId })
  assert.equal(opened.ok, true)
  return opened.state
}

test('编辑器：直接修改已有配置，保存后重开能读到新命令', async () => {
  await withHttp(async ({ call: request }) => {
    const state = await openSavedConfig(request)
    const edited = editDraft(state, state.selectedId, { command: 'echo' })
    const saved = await submitSave({ request, state: edited, action: SAVE_ACTION.UPDATE })
    assert.equal(saved.ok, true, JSON.stringify(saved.result))
    assert.equal((await request('/editor')).configs[0].command, 'echo')
  })
})

test('编辑器：复制后切到副本并改名，正常保存不会把自己的复制判作外部修改', async () => {
  await withHttp(async ({ call: request, workspace }) => {
    const state = await openSavedConfig(request)
    const copied = await submitDuplicate({ request, state, configId: state.selectedId })
    assert.equal(copied.ok, true, JSON.stringify(copied.result))
    const selected = switchDraft(afterDuplicate(state, copied.result), copied.result.configId)
    const renamed = editDraft(selected, selected.selectedId, { label: 'svc-test' })
    const saved = await submitSave({ request, state: renamed, action: SAVE_ACTION.UPDATE })
    assert.equal(saved.ok, true, JSON.stringify(saved.result))
    assert.deepEqual((await readLedger(workspace)).configs.map(item => item.label), ['svc', 'svc-test'])
    assert.deepEqual((await readTasks(workspace)).tasks.map(item => item.label), ['用户任务', 'svc', 'svc-test'])
  })
})

test('编辑器：复制事务认领已改名任务后，回执与真实提交一致，副本仍可保存', async () => {
  await withHttp(async ({ call: request, workspace }) => {
    await openSavedConfig(request)
    const dir = join(workspace, '.vscode')
    const ledger = await readLedger(workspace)
    const [source] = ledger.configs
    source.task.taskLabel = 'old'
    await writeFile(join(dir, 'dsh-tasks.json'), JSON.stringify(ledger))
    const original = task('svc', 'node', ['server.js'])
    await writeFile(join(dir, 'tasks.json'), tasksText(original, { ...original, label: 'other' }))
    const { state } = await openConfigEditor({ request, entry: 'manage', configId: source.configId })
    const copied = await submitDuplicate({ request, state, configId: state.selectedId })
    assert.equal(copied.ok, true, JSON.stringify(copied.result))
    const committed = await readLedger(workspace)
    assert.equal(committed.configs[0].task.taskLabel, 'other')
    const selected = switchDraft(afterDuplicate(state, copied.result), copied.result.configId)
    const renamed = editDraft(selected, selected.selectedId, { label: 'copy' })
    const saved = await submitSave({ request, state: renamed, action: SAVE_ACTION.UPDATE })
    assert.equal(saved.ok, true, JSON.stringify(saved.result))
    assert.deepEqual(copied.result.base.ledger.txn, committed.txn)
  })
})

test('编辑器：复制已写盘但连接中断，保留草稿并提示先核对结果，不能重试盲写', async () => {
  await withHttp(async ({ call, workspace }) => {
    const state = await openSavedConfig(call)
    const request = async (path, init) => {
      await call(path, init)
      throw new Error('连接中断')
    }
    const copied = await submitDuplicate({ request, state, configId: state.selectedId })
    assert.equal(copied.ok, false)
    assert.equal(copied.readOnly, true)
    assert.match(copied.failure.text, /无法确认复制结果/)
    assert.equal((await readLedger(workspace)).configs.length, 2)
  })
})

test('编辑器：复制时回滚未完成，不把不一致状态当成普通失败重试', async () => {
  const request = async () => ({ ok: false, code: 'workspace/unavailable', restoreFailed: true, inconsistent: true })
  const state = { base: { ledger: { configs: [] }, tasks: [] } }
  const copied = await submitDuplicate({ request, state, configId: 'svc' })
  assert.equal(copied.readOnly, true)
  assert.match(copied.failure.text, /任务和配置可能不一致/)
})

test('编辑器：复制前任务已被外部修改，不能用复制回执把旧草稿当成最新内容', async () => {
  await withHttp(async ({ call: request, workspace }) => {
    const state = await openSavedConfig(request)
    const path = join(workspace, '.vscode', 'tasks.json')
    const tasks = await readTasks(workspace)
    tasks.tasks.find(item => item.label === 'svc').command = 'external'
    const external = JSON.stringify(tasks)
    await writeFile(path, external)
    const copied = await submitDuplicate({ request, state, configId: state.selectedId })
    assert.equal(copied.ok, false)
    assert.equal(copied.result.code, 'config/externally-modified')
    assert.equal(await readFile(path, 'utf8'), external)
    assert.equal((await readLedger(workspace)).configs.length, 1)
  })
})

test('编辑器：其他窗口保存后再复制，不创建副本也不接受旧草稿', async () => {
  await withHttp(async ({ call: request, workspace }) => {
    const state = await openSavedConfig(request)
    const other = editDraft(state, state.selectedId, { label: 'other-window' })
    const saved = await submitSave({ request, state: other, action: SAVE_ACTION.UPDATE })
    assert.equal(saved.ok, true, JSON.stringify(saved.result))
    const copied = await submitDuplicate({ request, state, configId: state.selectedId })
    assert.equal(copied.ok, false)
    assert.equal(copied.result.code, 'config/externally-modified')
    assert.deepEqual((await readLedger(workspace)).configs.map(item => item.label), ['other-window'])
  })
})

test('编辑器：连续复制保留原草稿，之后外部修改副本仍拦截保存', async () => {
  await withHttp(async ({ call: request, workspace }) => {
    let state = await openSavedConfig(request)
    state = editDraft(state, state.selectedId, { label: 'draft' })
    for (const label of ['svc 副本', 'svc 副本 2']) {
      const copied = await submitDuplicate({ request, state, configId: state.selectedId })
      assert.equal(copied.ok, true, JSON.stringify(copied.result))
      assert.equal(copied.result.config.label, label)
      state = afterDuplicate(state, copied.result)
    }
    assert.equal(state.drafts.get(state.selectedId).label, 'draft')
    const path = join(workspace, '.vscode', 'tasks.json')
    const tasks = await readTasks(workspace)
    tasks.tasks.find(item => item.label === 'svc 副本 2').command = 'external'
    const external = JSON.stringify(tasks)
    await writeFile(path, external)
    const saved = await submitSave({ request, state, action: SAVE_ACTION.UPDATE })
    assert.equal(saved.failure.kind, 'conflict')
    assert.deepEqual(saved.result.files, ['tasks.json'])
    assert.equal(await readFile(path, 'utf8'), external)
  })
})

test('路由:/editor/duplicate 缺失或错误的基准不写盘', async () => {
  await withHttp(async ({ call }) => {
    const { selectedId: configId } = await openSavedConfig(call)
    for (const base of [undefined, { ledger: {}, tasks: [] }, { ledger: { configs: [] }, tasks: {} }]) {
      const reply = await call('/editor/duplicate', { method: 'POST', body: JSON.stringify({ configId, base }) })
      assert.equal(reply.reason, 'invalid-base')
    }
    assert.equal((await call('/editor')).configs.length, 1)
  })
})

test('路由:/editor/duplicate 缺 configId 时返回 config/invalid', async () => {
  await withHttp(async ({ call }) => {
    const targetId = await targetIdOf(call)
    const body = await call('/editor/duplicate', { method: 'POST', body: '{}' })
    assert.equal(body.ok, false)
    assert.equal(body.code, 'config/invalid')
    assert.equal(body.parameter, 'configId')
  })
})

test('路由:/configs/duplicate 复制成功,名字按并集判唯一', async () => {
  await withHttp(async ({ call }) => {
    const targetId = await targetIdOf(call)
    const saved = await call('/editor/save', { method: 'POST', body: JSON.stringify({ mode: 'create', configuration: configOf({ targetId }) }) })
    const copy = await call('/configs/duplicate', { method: 'POST', body: JSON.stringify({ configId: saved.configId }) })
    assert.equal(saved.ok, true, `create 失败: ${JSON.stringify(saved)}`)
    assert.equal(copy.ok, true, `duplicate 失败: ${JSON.stringify(copy)}`)
    assert.equal(copy.config.label, 'svc 副本')
    assert.equal('base' in copy, false, '普通面板复制不回传工作区快照')
    assert.equal(copy.config.hidden, false)
  })
})
