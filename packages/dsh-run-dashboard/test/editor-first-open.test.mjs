import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { API_PREFIX, createRouter } from '../src/routes.mjs'

const native = '{ "type": "process", "label": "API 服务", "command": "node", "problemMatcher": [] }'
const source = `{ "version": "2.0.0", "tasks": [ ${native} ] }`
const draft = { mode: 'create', configuration: { configId: 'svc', label: '服务', command: 'node' } }
const success = result => {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}

async function stack(t, afterTasksReplace = null) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-editor-open-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const old = join(workspace, '.dsh', 'run', 'configs.json')
  const tasks = join(workspace, '.vscode', 'tasks.json')
  const ledger = join(workspace, '.vscode', 'dsh-tasks.json')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  await writeFile(old, '{')
  await writeFile(tasks, source)
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ settingsStore, afterTasksReplace })
  const service = createService({
    dataDir, settingsStore, workspaceStore: store,
    loadWorkspace: ws => store.read(ws), scanWorkspace: ws => store.scan(ws),
  })
  t.after(async () => {
    await service.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  success(await service.init())
  const router = createRouter({
    ctx: { get: () => undefined }, name: 'run-dashboard', getService: async () => service,
    resolver: { resolve: async () => ({ ok: true, workspace }), notes: () => [] },
    store, capabilities: () => ({}), dataDir,
  })
  const http = async (path, body) => {
    let payload
    const req = {
      method: body ? 'POST' : 'GET', url: API_PREFIX + path,
      headers: body ? { 'content-type': 'application/json' } : {},
      on() {}, async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)) },
    }
    await router.handle(req, { setHeader() {}, writeHead() { return this }, end(text) { payload = JSON.parse(text) } })
    return payload
  }
  return { service, store, workspace, tasks, ledger, old, http }
}

for (const entry of ['service', 'HTTP']) {
  test(`编辑器首开 ${entry}：忽略旧文件，不接管原生任务，不生成账本`, async t => {
    const { service, http, workspace, tasks, ledger, old } = await stack(t)
    const opened = success(await (entry === 'service' ? service.openConfigEditor({ workspace }) : http('/editor')))
    assert.deepEqual(opened.configs, [])
    assert.deepEqual(opened.unownedTasks, ['API 服务'])
    assert.equal(await readFile(tasks, 'utf8'), source)
    assert.equal(await readFile(old, 'utf8'), '{')
    await assert.rejects(readFile(ledger), { code: 'ENOENT' })
  })

  test(`编辑器首存 ${entry}：无需先打开，只追加本次创建的任务，原生块仍未归属`, async t => {
    const { service, http, workspace, tasks, ledger, old } = await stack(t)
    success(await (entry === 'service' ? service.saveConfigEditor({ workspace, ...draft }) : http('/editor/save', draft)))
    const disk = JSON.parse(await readFile(ledger, 'utf8'))
    assert.deepEqual(disk.configs.map(item => item.configId), ['svc'])
    assert.ok((await readFile(tasks, 'utf8')).includes(native))
    assert.equal(await readFile(old, 'utf8'), '{')
    const reopened = success(await service.openConfigEditor({ workspace }))
    assert.deepEqual(reopened.unownedTasks, ['API 服务'])
    assert.deepEqual(reopened.configs.map(item => item.configId), ['svc'])
  })
}

test('统一锁：编辑器已替换任务而未提交账本时，扫描不能读到半份结果', async t => {
  let during
  const { service, store, workspace } = await stack(t, async () => { during = await store.scan(workspace) })
  success(await service.saveConfigEditor({ workspace, ...draft }))
  assert.equal(during.ok, false)
  assert.equal(during.reason, 'workspace-busy')
  const after = success(await store.scan(workspace))
  assert.deepEqual(after.configs.map(row => row.configId), ['svc'])
  assert.deepEqual(after.unownedTasks, ['API 服务'])
})

test('统一锁：编辑器与工具并发新建不互相覆盖，两个入口推进同一事务序号', async t => {
  const { service, workspace, store } = await stack(t)
  const epoch = store.epochOf(workspace)
  const results = await Promise.all([
    service.saveConfigEditor({ workspace, ...draft }),
    service.saveConfig({ workspace, configuration: { configId: 'worker', label: 'worker', command: 'node' } }),
  ])
  assert.deepEqual(results.map(result => success(result).revision).sort(), [1, 2])
  assert.ok(store.epochOf(workspace) >= epoch + 2)
  const after = success(await service.openConfigEditor({ workspace }))
  assert.deepEqual(after.configs.map(item => item.configId).sort(), ['svc', 'worker'])
})

test('编辑器首存与原生任务撞名时零写入，不把任务静默转成看板配置', async t => {
  const { service, workspace, tasks, ledger } = await stack(t)
  const saved = await service.saveConfigEditor({ ...draft, workspace, configuration: { ...draft.configuration, label: 'API 服务' } })
  assert.equal(saved.ok, false)
  assert.equal(saved.reason, 'label-taken')
  assert.equal(await readFile(tasks, 'utf8'), source)
  await assert.rejects(readFile(ledger), { code: 'ENOENT' })
})
