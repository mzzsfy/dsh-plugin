// 编辑器删除与继续保存:DELETE /configs?editor=true 复用原删除事务,载荷 { base } 在同一把锁内校验,
// 成功返回事务实际结果构造的 { ledger, tasks } 供编辑器接着保存。用真实临时工作区,不碰宿主。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createFrameSource } from '../src/lib/frames.mjs'
import { API_PREFIX, createRouter } from '../src/routes.mjs'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'

const safeRm = async (dir) => {
  for (let i = 0; i < 20; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(50)
    }
  }
}

const withTimeout = (promise, ms = 5000) =>
  Promise.race([
    promise,
    delay(ms, undefined, { ref: false }).then(() => {
      throw new Error(`超时 ${ms}ms`)
    }),
  ])

const tasksTextOf = (...tasks) => `${JSON.stringify({ version: '2.0.0', tasks }, null, 2)}\n`

const configOf = (over = {}) => ({
  label: 'svc',
  command: 'node',
  args: ['server.js'],
  options: { cwd: null, env: {} },
  targetId: 't-local',
  ...over,
})

// 纯编辑器层:不接 store,用模块自己的锁(删除/保存的判据与 store 路径同一套)
const withEditor = async (fn, options = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-editor-del-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const orphans = new Set(options.orphans ?? [])
  const editor = createConfigEditor({
    workspace,
    settings: async () => ({
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', sdkId: 'sdk-1', name: '本机' }], sdks: [{ sdkId: 'sdk-1', type: 'node' }] },
    }),
    orphanIds: () => orphans,
  })
  try {
    return await fn({ editor, workspace, dir })
  } finally {
    await safeRm(dir)
  }
}

// 真实装配:store + service + 路由,HTTP 走 createRouter 的真实分发
const withStack = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-editor-del-stack-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const service = createService({
    dataDir,
    spawnProcess: fakeSpawnProcess,
    resolveExecutable: async (command) => ({ ok: true, path: command }),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: store,
    frames: createFrameSource({ records: () => ({ byRunId: () => null }) }),
    timings: () => ({ local: { gracefulMs: 200, forceMs: 800 } }),
  })
  const router = createRouter({
    ctx: { get: () => undefined },
    name: 'run-dashboard',
    getService: async () => service,
    resolver: { resolve: async () => ({ ok: true, workspace }), notes: () => [] },
    store: { read: async () => ({ ok: true, configs: [], revision: 0, tasks: { labels: [] } }) },
    capabilities: () => ({}),
    dataDir,
  })
  try {
    await service.init()
    return await fn({ service, store, workspace, router, dir })
  } finally {
    await service.shutdown()
    await delay(120)
    await safeRm(dir)
  }
}

// DELETE 带查询串与可选 JSON 载荷,走路由真实分发
const httpDelete = async (router, query, body = null) => {
  let payload = null
  const res = {
    statusCode: 0,
    setHeader() {},
    end(text) {
      payload = text === undefined ? null : JSON.parse(text)
    },
    writeHead(status) {
      this.statusCode = status
      return this
    },
  }
  const chunks = body === null ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const req = {
    method: 'DELETE',
    url: `${API_PREFIX}/configs?${query}`,
    headers: body === null ? {} : { 'content-type': 'application/json' },
    on() {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  await router.handle(req, res)
  return payload
}

test('编辑器删除:带基准成功删除,返回事务结果 base,继续保存落盘', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const opened = await editor.openEditor()
    assert.equal(opened.ok, true, JSON.stringify(opened))
    const saved = await editor.saveConfiguration({ configuration: configOf(), mode: 'create', base: opened.base })
    assert.equal(saved.ok, true, JSON.stringify(saved))

    const opened2 = await editor.openEditor()
    assert.equal(opened2.ok, true)
    const removed = await editor.deleteConfiguration({
      configId: saved.configId,
      expectedRevision: opened2.revision,
      base: opened2.base,
    })
    assert.equal(removed.ok, true, JSON.stringify(removed))
    assert.equal(removed.configId, saved.configId)
    assert.equal(removed.revision, 2)
    assert.equal(removed.base.ledger.configs.length, 0, 'base 来自事务候选账本')
    assert.equal(removed.base.tasks.length, 0, 'base 的任务数组不含已删任务')

    const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.equal(disk.configs.length, 0)
    assert.deepEqual(disk.retiredIds, [saved.configId])
    assert.equal(disk.txn.seq, 2)
    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    assert.equal(tasks.tasks.length, 0)

    // 新基准可用:拿返回的 base 保存新配置,不再判外部修改
    const next = await editor.saveConfiguration({
      configuration: configOf({ label: 'svc2', command: 'node', args: ['x.js'] }),
      mode: 'create',
      base: removed.base,
    })
    assert.equal(next.ok, true, JSON.stringify(next))
    assert.equal(next.revision, 3)
  })
})

test('编辑器删除:基准是陈旧快照时按外部修改拒绝,文件一个字节不动', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    assert.equal(created.ok, true)
    const opened = await editor.openEditor()
    assert.equal(opened.ok, true)

    // 外部改任务文件:新增一条用户任务(语义变了)
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    await writeFile(tasksPath, tasksTextOf({ label: '用户任务', type: 'shell', command: 'echo hi' }), 'utf8')

    const removed = await editor.deleteConfiguration({
      configId: created.configId,
      expectedRevision: opened.revision,
      base: opened.base,
    })
    assert.equal(removed.ok, false)
    assert.equal(removed.code, 'config/externally-modified', JSON.stringify(removed))
    assert.ok(Array.isArray(removed.files) && removed.files.includes('tasks.json'), JSON.stringify(removed))

    // 未删:账本与退役集原样
    const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.equal(disk.configs.length, 1)
    assert.equal(disk.txn.seq, 1)
    const tasks = JSON.parse(await readFile(tasksPath, 'utf8'))
    assert.equal(tasks.tasks.length, 1)
  })
})

test('编辑器删除:expectedRevision 不符时按冲突拒绝,不校验基准先于 not-found', async () => {
  await withEditor(async ({ editor }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    assert.equal(created.ok, true)
    const opened = await editor.openEditor()
    const removed = await editor.deleteConfiguration({
      configId: created.configId,
      expectedRevision: opened.revision + 1,
      base: opened.base,
    })
    assert.equal(removed.ok, false)
    assert.equal(removed.code, 'config/conflict')
    assert.equal(removed.revision, opened.revision)

    const missing = await editor.deleteConfiguration({
      configId: 'no-such',
      base: opened.base,
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'config/not-found')
  })
})

test('编辑器删除:不带 base 的删除响应保持原形状(不新增 base 字段)', async () => {
  await withEditor(async ({ editor }) => {
    const created = await editor.saveConfiguration({ configuration: configOf(), mode: 'create' })
    assert.equal(created.ok, true)
    const removed = await editor.deleteConfiguration({ configId: created.configId })
    assert.equal(removed.ok, true)
    assert.equal('base' in removed, false)
    assert.deepEqual(Object.keys(removed), ['ok', 'configId', 'revision'])
  })
})

test('HTTP DELETE /configs?editor=true:拒绝缺失或过期的基准；重新打开后删除，普通删除不返回基准', async () => {
  await withStack(async ({ service, router, workspace }) => {
    // 全局设置为空:配置不带目标绑定(等同于本机系统环境)
    const draftOf = (over = {}) => configOf({ ...over, targetId: null })
    const opened = await withTimeout(service.openConfigEditor({ workspace }))
    assert.equal(opened.ok, true, JSON.stringify(opened))
    const saved = await withTimeout(
      service.saveConfigEditor({ workspace, mode: 'create', configuration: draftOf(), base: opened.base }),
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))

    const beforeChange = await service.openConfigEditor({ workspace })
    const params = new URLSearchParams({ configId: saved.configId, editor: 'true', expectedRevision: String(saved.revision) })
    for (const body of [null, {}, { base: null }, { base: { ledger: {}, tasks: [] } }]) {
      const invalid = await httpDelete(router, params.toString(), body)
      assert.equal(invalid.code, 'config/invalid')
      assert.equal(invalid.parameter, 'base')
    }
    // 陈旧基准:外部把补充文件里的 label 改掉
    const supplementPath = join(workspace, '.vscode', 'dsh-tasks.json')
    const ledger = JSON.parse(await readFile(supplementPath, 'utf8'))
    ledger.configs[0].label = '手改的名字'
    await writeFile(supplementPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')

    const rejected = await withTimeout(httpDelete(router, params.toString(), { base: beforeChange.base }))
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'config/externally-modified', JSON.stringify(rejected))

    // 重新打开拿新基准,再删:成功并返回继续保存的 base
    const opened2 = await withTimeout(service.openConfigEditor({ workspace }))
    assert.equal(opened2.ok, true)
    const removed = await withTimeout(
      httpDelete(router, params.toString().replace(`expectedRevision=${saved.revision}`, `expectedRevision=${opened2.revision}`), { base: opened2.base }),
    )
    assert.equal(removed.ok, true, JSON.stringify(removed))
    assert.equal(removed.configId, saved.configId)
    assert.equal(removed.revision, 2)
    assert.equal(removed.base.ledger.configs.length, 0)
    assert.deepEqual(removed.base.ledger.retiredIds, [saved.configId])
    assert.equal(removed.base.tasks.length, 0)

    // 无 editor 参数的原行为:同一路由走 Agent 的 deleteConfig,响应不带 base
    const created2 = await withTimeout(
      service.saveConfigEditor({ workspace, mode: 'create', configuration: draftOf({ label: 'svc3', command: 'node', args: ['y.js'] }) }),
    )
    assert.equal(created2.ok, true, JSON.stringify(created2))
    assert.equal(created2.revision, removed.revision + 1)
    const plain = await withTimeout(httpDelete(router, new URLSearchParams({ configId: created2.configId }).toString()))
    assert.equal(plain.ok, true, JSON.stringify(plain))
    assert.equal('base' in plain, false)
    assert.equal(plain.revision, created2.revision + 1)
  })
})
