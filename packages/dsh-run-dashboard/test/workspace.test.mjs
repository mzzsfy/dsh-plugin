// 工作区存储适配器:第 3 节读写与第 8 节 L698 并发口径的唯一入口。
//
// 守的四条:
//   1. 每个工作区一把进程内写锁,面板、编辑器、Agent 的写入串行;不加跨进程锁
//   2. 锁外只做无副作用的 plan;实际写入以锁内重读为准
//   3. 面板/编辑器的读取也在锁内(与写共用同一把),所以它们看不到未提交的配对
//   4. Agent 的 scan 不进锁:两组(各读两个文件)语义指纹都一致才采信,最多三次;
//      与本进程事务 epoch 不符或三次都不一致时返回 internal

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

const settingsOk = () => ({ ok: true, settings: { targets: [{ targetId: 't1', type: 'local', sdkId: 's1', name: '本机' }], sdks: [{ sdkId: 's1', type: 'node' }] } })

// 每个用例自带超时:挂起要变成一条失败,不能把整个测试进程拖住
const withTimeout = (promise, ms = 5000) =>
  Promise.race([
    promise,
    delay(ms).then(() => {
      throw new Error(`超时 ${ms}ms`)
    }),
  ])

// 已迁移的账本:带可信迁移记录(sourceFingerprint 非 null、globalIds 为空),读写都不触发迁移
const migratedRecord = { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }

// 磁盘上的 r24 形态账本(r24 L126:任务字段只在 configs[].task 副本里)
const supplementText = (configs, extra = {}) =>
  `${JSON.stringify(
    {
      version: 1,
      txn: { seq: 4, tasksDigest: 'd-tasks', configsDigest: 'd-configs' },
      retiredIds: [],
      groups: [{ name: '组一', collapsed: false, lastOrder: null, createdSeq: 0 }],
      configs,
      ...extra,
    },
    null,
    2,
  )}\n`

const tasksText = (tasks) => `${JSON.stringify({ version: '2.0.0', tasks }, null, 2)}\n`

const diskConfig = (over = {}) => ({
  configId: 'svc',
  label: '服务',
  task: { taskLabel: '服务', command: 'node', args: ['server.js'] },
  targetId: 't1',
  order: 0,
  ...over,
})

const withWorkspace = async (fn, { tasks, supplement, legacy } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ws-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  if (tasks !== undefined) await writeFile(join(workspace, '.vscode', 'tasks.json'), tasks, 'utf8')
  if (supplement !== undefined) await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), supplement, 'utf8')
  if (legacy !== undefined) {
    await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
    await writeFile(join(workspace, '.dsh', 'run', 'configs.json'), legacy, 'utf8')
  }
  // 与生产同形:全局设置用真实存储实例(迁移的第三步靠它补建目标与 SDK,且与设置页共享同一把写锁)
  const settingsStore = createSettingsStore({ dataDir: join(dir, 'data') })
  const store = createWorkspaceStore({ dataDir: join(dir, 'data'), settingsStore, settings: async () => settingsOk(), orphanIds: () => new Set() })
  try {
    return await fn({ store, workspace, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('读取:普通读取给出平铺配置、任务副本与 revision,不做任何写', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const read = await store.read(workspace)
      assert.equal(read.ok, true, JSON.stringify(read))
      assert.equal(read.revision, 4)
      const config = read.configs.find((item) => item.configId === 'svc')
      assert.equal(config.command, 'node')
      assert.deepEqual(config.args, ['server.js'])
      assert.equal(config.taskLabel, '服务')
      // 配置已在账本里,读取既不迁移也不改任务文件
      assert.equal(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'), tasksText([{ label: '服务', type: 'process', command: 'node', args: ['server.js'] }]))
    },
    { tasks: tasksText([{ label: '服务', type: 'process', command: 'node', args: ['server.js'] }]), supplement: supplementText([diskConfig()]) },
  )
})

test('读取:不泄露内部行字段(extra/inflight 之类只属于适配器)', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const read = await store.read(workspace)
      const config = read.configs[0]
      for (const key of ['extra', 'inflight', 'task']) {
        assert.equal(key in config, false, `读取结果里不该出现 ${key}`)
      }
    },
    { tasks: tasksText([]), supplement: supplementText([diskConfig()]) },
  )
})

test('读取:DSH 任务手工加了 dependsOn 时配置不可运行,reason=task-field-conflict(r24 L130)', async () => {
  const conflicted = { label: '服务', type: 'process', command: 'node', args: ['server.js'], dependsOn: ['其它任务'] }
  await withWorkspace(
    async ({ store, workspace }) => {
      const read = await store.read(workspace)
      const config = read.configs.find((item) => item.configId === 'svc')
      assert.equal(config.runnable, false, '带 dependsOn 的 DSH 任务所属配置不可运行')
      assert.equal(config.reason, 'task-field-conflict')
    },
    { tasks: tasksText([conflicted]), supplement: supplementText([diskConfig({ targetId: null })]) },
  )
})

test('读取:用户自己的任务带 dependsOn 不算 DSH 字段冲突', async () => {
  const userTask = { label: '用户任务', type: 'shell', command: 'echo', dependsOn: ['别的'] }
  await withWorkspace(
    async ({ store, workspace }) => {
      const read = await store.read(workspace)
      const config = read.configs.find((item) => item.configId === 'svc')
      assert.equal(config.runnable, true, JSON.stringify(config))
      assert.equal(config.reason, null)
    },
    {
      tasks: tasksText([{ label: '服务', type: 'process', command: 'node', args: ['server.js'] }, userTask]),
      supplement: supplementText([diskConfig({ targetId: null })]),
    },
  )
})

test('写锁:同一工作区的两次写入串行,第二次在锁内看到第一次的结果', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const order = []
      const first = store.write(workspace, async (loaded) => {
        order.push(['first:enter', loaded.revision])
        await delay(60)
        order.push('first:exit')
        return { ok: true, ledger: { ...loaded.ledger, groups: loaded.ledger.groups ?? [], txn: { ...loaded.ledger.txn, seq: 5 } } }
      })
      const second = store.write(workspace, async (loaded) => {
        order.push(['second:enter', loaded.revision])
        return { ok: true, ledger: { ...loaded.ledger, groups: loaded.ledger.groups ?? [], txn: { ...loaded.ledger.txn, seq: 6 } } }
      })
      const [a, b] = await Promise.all([first, second])
      assert.equal(a.ok, true, JSON.stringify(a))
      assert.equal(b.ok, true, JSON.stringify(b))
      assert.deepEqual(order[0], ['first:enter', 4])
      assert.equal(order[1], 'first:exit')
      // 第二次拿到的是锁内重读的结果:第一次已经把 seq 推到 5
      assert.deepEqual(order[2], ['second:enter', 5])
    },
    // 账本里那条配置要有一条同名任务,否则写盘前校验按 L193 正确拦下(与本用例要测的锁无关)
    { tasks: tasksText([{ label: '服务', type: 'process', command: 'node', args: ['server.js'] }]), supplement: supplementText([diskConfig()]) },
  )
})

test('写锁:不同工作区的写入互不阻塞', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ws2-'))
  const mk = async (name) => {
    const workspace = join(dir, name)
    await mkdir(join(workspace, '.vscode'), { recursive: true })
    await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), supplementText([]), 'utf8')
    await writeFile(join(workspace, '.vscode', 'tasks.json'), tasksText([]), 'utf8')
    return workspace
  }
  const [wsA, wsB] = [await mk('a'), await mk('b')]
  // 与生产同形:全局设置用真实存储实例(迁移的第三步靠它补建目标与 SDK,且与设置页共享同一把写锁)
  const settingsStore = createSettingsStore({ dataDir: join(dir, 'data') })
  const store = createWorkspaceStore({ dataDir: join(dir, 'data'), settingsStore, settings: async () => settingsOk(), orphanIds: () => new Set() })
  try {
    // 两个写回调都拿到锁才放行；超时仅用于在错误地串行化时解除死锁。
    const entered = new Set()
    const barrier = Promise.withResolvers()
    const timeout = setTimeout(() => barrier.resolve(false), 15 * 1000)
    try {
      const results = await Promise.all([wsA, wsB].map(workspace => store.write(workspace, async () => {
        entered.add(workspace)
        if (entered.size === 2) barrier.resolve(true)
        return { ok: await barrier.promise }
      })))
      assert.deepEqual(results.map(result => result.ok), [true, true], '不同工作区的写回调必须能同时持锁并提交')
      assert.equal(entered.size, 2)
    } finally { clearTimeout(timeout) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('写锁:锁定期间面板读取排在写之后,读不到未提交的中间态', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const events = []
      const writing = store.write(workspace, async (loaded) => {
        events.push('write:enter')
        // 模拟「投影事务已经写了 tasks、补充文件还没写」的窗口
        await delay(80)
        events.push('write:exit')
        return { ok: true, ledger: loaded.ledger }
      })
      await delay(10)
      const reading = store.read(workspace).then(() => events.push('read'))
      await Promise.all([writing, reading])
      assert.deepEqual(events, ['write:enter', 'write:exit', 'read'], '读取在写锁内排队,不插进两步写之间')
    },
    { tasks: tasksText([]), supplement: supplementText([diskConfig()]) },
  )
})

test('写锁:fn 抛错时锁照样释放,后续写入不被卡住', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const failed = await store.write(workspace, async () => {
        throw new Error('boom')
      })
      assert.equal(failed.ok, false)
      const next = await store.write(workspace, async (loaded) => ({ ok: true, ledger: loaded.ledger }))
      assert.equal(next.ok, true)
    },
    { tasks: tasksText([]), supplement: supplementText([]) },
  )
})

test('scan:写入持锁期间 scan 不被挡住,但也不采信写到一半的读数', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      let entered = () => {}
      const enteredPromise = new Promise((resolve) => {
        entered = resolve
      })
      let release = () => {}
      const gate = new Promise((resolve) => {
        release = resolve
      })
      const writing = store.write(workspace, async (loaded) => {
        entered()
        await gate
        return { ok: true, ledger: loaded.ledger }
      })
      try {
        await enteredPromise
        // 持锁且尚未写盘:这组读数可以采信,scan 必须能拿到结果而不是卡在锁上
        const during = await withTimeout(store.scan(workspace), 3000)
        // scan 不进锁:它要么给出一致快照,要么明确报「正在写入」,不能挂起也不能给出半件
        assert.ok(during.ok === true || during.reason === 'workspace-busy', JSON.stringify(during))
      } finally {
        release()
        await writing
      }
      // 写入结束后再 scan 一次:仍然得到一致快照
      const after = await store.scan(workspace)
      assert.equal(after.ok, true, JSON.stringify(after))
    },
    { tasks: tasksText([]), supplement: supplementText([diskConfig()]) },
  )
})

test('scan:已实际写下一件(中途态)时必须识别为 busy,不把半件当快照', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      let entered = () => {}
      const enteredPromise = new Promise((resolve) => {
        entered = resolve
      })
      let release = () => {}
      const gate = new Promise((resolve) => {
        release = resolve
      })
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      // 模拟投影事务的中间态:任务文件已改、补充文件还没改
      const writing = store.write(workspace, async (loaded) => {
        await writeFile(tasksPath, tasksText([{ label: '半件任务', type: 'process', command: 'node' }]), 'utf8')
        entered()
        await gate
        return { ok: true, ledger: loaded.ledger }
      })
      try {
        await enteredPromise
        const during = await withTimeout(store.scan(workspace), 5000)
        assert.equal(during.ok, false, '写到一半时不得采信')
        assert.equal(during.reason, 'workspace-busy')
      } finally {
        release()
        await writing
      }
    },
    { tasks: tasksText([]), supplement: supplementText([diskConfig()]) },
  )
})

test('scan:读到「新 tasks 配旧补充文件」时重来,不采信未提交的配对', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const supplementPath = join(workspace, '.vscode', 'dsh-tasks.json')
      // 第一组读取的过程中:补充文件被换成新内容、任务文件也换掉 → 前后指纹不一致
      let groups = 0
      const hook = () => {
        groups += 1
        // 第一次读到任务文件时把补充文件换掉:前后两组指纹必然对不上
        if (groups !== 1) return
        return writeFile(supplementPath, supplementText([diskConfig({ order: 1000 })]), 'utf8').then(() =>
          writeFile(tasksPath, tasksText([]), 'utf8'),
        )
      }
      const scanned = await store.scan(workspace, { onRead: hook })
      assert.equal(scanned.ok, true, JSON.stringify(scanned))
      assert.ok(groups >= 2, '第一组不一致必须整组重来')
    },
    { tasks: tasksText([]), supplement: supplementText([diskConfig()]) },
  )
})

test('scan:首读解析失败、随后读到完好文件时必须重试,不把一瞬间的坏读当结论', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const good = tasksText([{ label: '用户任务', type: 'shell', command: 'echo' }])
      let calls = 0
      const hook = async (point) => {
        if (point !== 'tasks') return
        calls += 1
        // 第一次读到的是半个文件(模拟正在被外部工具改写),之后恢复完好
        if (calls === 1) await writeFile(tasksPath, '{"version": "2.0.0", "tasks": [', 'utf8')
        if (calls === 2) await writeFile(tasksPath, good, 'utf8')
      }
      const scanned = await store.scan(workspace, { onRead: hook })
      assert.equal(scanned.ok, true, `首读损坏不能直接当结论: ${JSON.stringify(scanned).slice(0, 200)}`)
    },
    { tasks: tasksText([{ label: '用户任务', type: 'shell', command: 'echo' }]) },
  )
})

test('scan:两个不同的坏文件不能因为指纹都是空而看起来一致', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      let calls = 0
      const hook = async (point) => {
        if (point !== 'tasks') return
        calls += 1
        // 每次读到不同的坏内容:两次读数不稳定,必须重试而不是直接报损坏
        await writeFile(tasksPath, `{"坏的": ${calls}},`, 'utf8')
      }
      const scanned = await store.scan(workspace, { onRead: hook })
      assert.equal(scanned.ok, false)
      assert.equal(scanned.reason, 'workspace-busy', '一直不稳定时按忙碌收场,不是报告某个坏文件')
    },
    { tasks: tasksText([]) },
  )
})

test('scan:三次都不一致时返回 internal,说明工作区正在写入', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const supplementPath = join(workspace, '.vscode', 'dsh-tasks.json')
      let seq = 10
      const hook = () => {
        // 每一组读取都被改一次:永远对不上
        seq += 1
        return writeFile(supplementPath, supplementText([diskConfig({ order: seq * 1000 })]), 'utf8')
      }
      const scanned = await store.scan(workspace, { onRead: hook })
      assert.equal(scanned.ok, false)
      assert.equal(scanned.code, 'internal')
      assert.equal(scanned.reason, 'workspace-busy')
    },
    { tasks: tasksText([]), supplement: supplementText([diskConfig()]) },
  )
})

test('scan 严格两组读取:每次尝试恰好读两次补充文件与两次任务文件', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const reads = []
      const counter = (name) => {
        if (name !== 'settle') reads.push(name)
      }
      const scanned = await store.scan(workspace, { onRead: counter })
      assert.equal(scanned.ok, true, JSON.stringify(scanned))
      assert.deepEqual(reads, ['supplement', 'tasks', 'supplement', 'tasks'])
    },
    { tasks: tasksText([]), supplement: supplementText([diskConfig()]) },
  )
})

test('迁移:旧文件在而账本为空时,首次读访问即完成迁移(r24 L251)', async () => {
  const legacy = `{"version":"1","configurations":[{"id":"api","label":"API","name":"API","run":{"shellCommand":"node server.js"}}]}`
  await withWorkspace(
    async ({ store, workspace }) => {
      const read = await withTimeout(store.read(workspace))
      assert.equal(read.ok, true, JSON.stringify(read))
      assert.equal(read.migrated, true, '首次读访问就把迁移做完')
      assert.deepEqual(read.configs.map((item) => item.configId), ['api'], '旧配置变成了账本里的配置')
      assert.equal(read.configs[0].command, 'node server.js', 'shellCommand 原样作为命令行')
      const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
      assert.equal(typeof disk.migration.sourceFingerprint, 'string', '留下了源指纹')
      assert.deepEqual(disk.migration.globalIds, [])
    },
    { tasks: tasksText([]), supplement: supplementText([]), legacy },
  )
})

test('迁移:旧文件不存在而账本已有配置时,首次读访问补一条 sourceFingerprint:null 的记录并填 txn', async () => {
  await withWorkspace(
    async ({ store, workspace }) => {
      const read = await withTimeout(store.read(workspace))
      assert.equal(read.ok, true, JSON.stringify(read))
      // 账本非空 + 旧文件不在 + 没有记录:迁移走「补一条 sourceFingerprint:null 的记录」
      assert.equal(read.migrated, true, '首次读访问补记录并填 txn')
      assert.equal(read.needsMigrationRecord, false, '补完之后不再是待补状态')
      // 补记录是一次账本事务,锁内完成;之后的写入不再重复增长
      const written = await store.write(workspace, async (loaded) => ({ ok: true, ledger: loaded.ledger }))
      assert.equal(written.ok, true, JSON.stringify(written))
      const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
      assert.equal(disk.migration.sourceFingerprint, null)
      assert.equal(typeof disk.migration.completedAt, 'string')
      assert.deepEqual(disk.migration.globalIds, [])
      // 补迁移记录是一次账本事务:seq 只增长一次,四键齐全
      assert.ok(disk.txn.seq >= 5, 'seq 递增')
      assert.equal(disk.txn.state, 'committed')
      assert.equal(typeof disk.txn.tasksDigest, 'string')
      assert.equal(typeof disk.txn.configsDigest, 'string')
      assert.deepEqual(disk.configs.map((item) => item.configId), ['svc'], '账本原样保留,不追加旧配置')
    },
    {
      tasks: tasksText([{ label: '服务', type: 'process', command: 'node', args: ['server.js'] }]),
      supplement: (() => {
        const text = supplementText([diskConfig()])
        const value = JSON.parse(text)
        delete value.migration
        return `${JSON.stringify(value, null, 2)}\n`
      })(),
    },
  )
})
