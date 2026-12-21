// 编辑器入口的首次访问即迁移 + 统一工作区锁(r24 L251、L698)。
//
// 这一组只从**生产入口**起:service.openConfigEditor / GET /editor / editor save,
// 不拿 store 内部件冒充「编辑器被打开过」。每一条都要求旧文件在、账本空的起点,
// 迁移必须由这个入口自己完成。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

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
    delay(ms).then(() => {
      throw new Error(`超时 ${ms}ms`)
    }),
  ])

// 旧形态:一条带 runtime 的 shell 命令配置(r24 L269 的迁移输入)
const LEGACY_RUNTIME_ID = 'node-20'
const legacyText = () =>
  `${JSON.stringify(
    {
      version: '1',
      configurations: [
        {
          id: 'api-server',
          label: 'API 服务',
          name: 'API 服务',
          runtime: LEGACY_RUNTIME_ID,
          run: { command: process.execPath, args: ['-e', 'process.stdout.write("up\\n")'] },
        },
      ],
    },
    null,
    2,
  )}\n`

// 真实装配:设置存储、工作区 store、服务。store 同时交给 service 与 editor
const withStack = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-editor-mig-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const dshHome = join(dir, 'home')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  await mkdir(join(dshHome, 'run'), { recursive: true })
  await writeFile(
    join(dshHome, 'run', 'runtimes.json'),
    `${JSON.stringify({ node: [{ id: LEGACY_RUNTIME_ID, label: 'Node 20', path: join(process.execPath, '..') }] })}\n`,
    'utf8',
  )
  await writeFile(join(workspace, '.dsh', 'run', 'configs.json'), legacyText(), 'utf8')
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({
    dataDir,
    settingsStore,
    runtimePoolPath: join(dshHome, 'run', 'runtimes.json'),
  })
  const service = createService({
    dataDir,
    spawnProcess: fakeSpawnProcess,
    resolveExecutable: async (command) => ({ ok: true, path: command }),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    // 编辑器与 store 共用同一把锁、同一份 epoch(L698)
    workspaceStore: store,
    frames: createFrameSource({ records: () => ({ byRunId: () => null }) }),
    timings: () => ({ local: { gracefulMs: 200, forceMs: 800 } }),
  })
  try {
    await service.init()
    return await fn({ service, store, settingsStore, workspace, dataDir })
  } finally {
    await service.shutdown()
    await delay(120)
    await safeRm(dir)
  }
}

// 走真实分发入口:路径、方法、解析都由路由自己决定
const httpCall = async (router, path, { method = 'GET', body = null } = {}) => {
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
    method,
    url: `${API_PREFIX}${path}`,
    headers: body === null ? {} : { 'content-type': 'application/json' },
    on() {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  await router.handle(req, res)
  return payload
}

const migratedOnDisk = async (workspace) => {
  const text = await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8').catch(() => '')
  if (text === '') return false
  const disk = JSON.parse(text)
  return Array.isArray(disk.migration?.globalIds) === true && disk.migration.globalIds.length === 0
}

test('编辑器首开:service.openConfigEditor 当第一触发,自己完成迁移并给出配置(不是空列表)', async () => {
  await withStack(async ({ service, workspace }) => {
    assert.equal(await migratedOnDisk(workspace), false, '起点未迁移')
    const opened = await withTimeout(service.openConfigEditor({ workspace }))
    assert.equal(opened.ok, true, JSON.stringify(opened))
    assert.equal(await migratedOnDisk(workspace), true, '编辑器打开即完成迁移')
    assert.equal(opened.configs.length, 1, '返回迁移来的那条配置,而不是空配置')
    assert.equal(opened.configs[0].configId, 'api-server')
    assert.equal(opened.configs[0].label, 'API 服务')
    assert.equal(opened.configs[0].runnable, true, '迁移出的目标可解析')
  })
})

test('编辑器首开:真实 HTTP GET /editor 当第一触发,同样完成迁移', async () => {
  await withStack(async ({ service, workspace, dataDir }) => {
    assert.equal(await migratedOnDisk(workspace), false, '起点未迁移')
    const router = createRouter({
      ctx: { get: () => undefined },
      name: 'run-dashboard',
      getService: async () => service,
      resolver: { resolve: async () => ({ ok: true, workspace }), notes: () => [] },
      store: { read: async () => ({ ok: true, configs: [], revision: 0, tasks: { labels: [] } }) },
      capabilities: () => ({}),
      dataDir,
    })
    const payload = await withTimeout(httpCall(router, '/editor'))
    assert.equal(payload.ok, true, JSON.stringify(payload))
    assert.equal(await migratedOnDisk(workspace), true, 'HTTP 打开即完成迁移')
    assert.equal(payload.configs.length, 1, '返回迁移来的配置')
  })
})

test('编辑器首开:首次 editor save 当第一触发,自己完成迁移(前面没有 open)', async () => {
  await withStack(async ({ service, workspace }) => {
    assert.equal(await migratedOnDisk(workspace), false, '起点未迁移')
    // 只有 save,没有 open:迁移必须由这一笔写入自己完成
    const saved = await withTimeout(
      service.saveConfigEditor({
        workspace,
        mode: 'create',
        configuration: { configId: 'svc-2', label: 'svc-2', command: process.execPath, args: ['-e', '1'] },
      }),
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    // 迁移来的旧配置还在,新配置也进去了
    const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.deepEqual(disk.configs.map((item) => item.configId).sort(), ['api-server', 'svc-2'])
  })
})

test('编辑器首开:真实 HTTP POST /editor/save 当第一触发,自己完成迁移', async () => {
  await withStack(async ({ service, workspace, dataDir }) => {
    assert.equal(await migratedOnDisk(workspace), false, '起点未迁移')
    const router = createRouter({
      ctx: { get: () => undefined },
      name: 'run-dashboard',
      getService: async () => service,
      resolver: { resolve: async () => ({ ok: true, workspace }), notes: () => [] },
      store: { read: async () => ({ ok: true, configs: [], revision: 0, tasks: { labels: [] } }) },
      capabilities: () => ({}),
      dataDir,
    })
    const payload = await withTimeout(
      httpCall(router, '/editor/save', {
        method: 'POST',
        body: { mode: 'create', configuration: { configId: 'svc-9', label: 'svc-9', command: process.execPath, args: ['-e', '1'] } },
      }),
    )
    assert.equal(payload.ok, true, JSON.stringify(payload))
    assert.equal(await migratedOnDisk(workspace), true, 'HTTP 保存即完成迁移')
    const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.deepEqual(disk.configs.map((item) => item.configId).sort(), ['api-server', 'svc-9'])
  })
})

test('统一锁:编辑器持锁期间并发 scan 不得读到半成品', async () => {
  await withStack(async ({ service, store, workspace }) => {
    // 先让工作区进入已迁移状态,排除迁移本身干扰
    const first = await store.scan(workspace)
    assert.equal(first.ok, true, JSON.stringify(first))

    let entered = () => {}
    const enteredPromise = new Promise((resolve) => {
      entered = resolve
    })
    let release = () => {}
    const gate = new Promise((resolve) => {
      release = resolve
    })
    // 通过 store 借出的同一把锁占住工作区(这就是编辑器在生产里走的那把)
    const holding = store.withLock(workspace, async () => {
      // 写出一个「任务文件已改、补充文件没改」的中间态
      await writeFile(
        join(workspace, '.vscode', 'tasks.json'),
        `${JSON.stringify({ version: '2.0.0', tasks: [{ label: '半件', type: 'process', command: 'node' }] }, null, 2)}\n`,
        'utf8',
      )
      entered()
      await gate
    })
    try {
      await withTimeout(enteredPromise)
      const during = await withTimeout(store.scan(workspace), 8000)
      assert.equal(during.ok, false, '写到一半时不得采信')
      assert.equal(during.reason, 'workspace-busy')
    } finally {
      release()
      await holding
    }
    // 锁释放后恢复正常
    const after = await store.scan(workspace)
    assert.equal(after.ok, true, JSON.stringify(after))
  })
})

test('统一锁:编辑器写入与 Agent 写入串行,不互相踩(epoch 同一份)', async () => {
  await withStack(async ({ service, store, workspace }) => {
    const opened = await withTimeout(service.openConfigEditor({ workspace }))
    assert.equal(opened.ok, true, JSON.stringify(opened))
    const epochBefore = store.epochOf(workspace)
    // 编辑器的保存会经过与 Agent 同一个 epoch 计数
    const saved = await withTimeout(
      service.saveConfigEditor({ mode: 'create',
        workspace,
        configuration: { configId: 'svc-3', label: 'svc-3', command: process.execPath, args: ['-e', '1'] },
      }),
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    assert.ok(store.epochOf(workspace) > epochBefore, '编辑器的写入推进了同一份 epoch')
  })
})

test('编辑器首开:迁移撞名时按损坏报,不落任何新文件', async () => {
  await withStack(async ({ service, workspace }) => {
    // 任务文件里已经有一条与旧配置同名的任务:迁移判撞名,不接管
    await writeFile(
      join(workspace, '.vscode', 'tasks.json'),
      `${JSON.stringify({ version: '2.0.0', tasks: [{ label: 'API 服务', type: 'shell', command: 'echo 用户自己的' }] }, null, 2)}\n`,
      'utf8',
    )
    const tasksBefore = await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
    const opened = await withTimeout(service.openConfigEditor({ workspace }))
    assert.equal(opened.ok, false, '撞名时编辑器入口按损坏拒绝')
    assert.equal(opened.reason, 'migration-collision')
    assert.equal(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'), tasksBefore, '用户任务一个字节不动')
    const supplement = await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8').catch(() => null)
    assert.equal(supplement, null, '不生成补充文件')
    assert.equal(await migratedOnDisk(workspace), false, '不写迁移记录')
  })
})
