// 响应契约:scan / environments 的顶层键与三段结构逐个核对。
// 断言直接比对键的集合,不写「只断言部分字段」的弱断言——字段少一个、多一个都要红。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { supplementPathOf } from '../src/lib/ledger.mjs'
import { targetIdOf } from '../src/lib/settings.mjs'

// scan 的顶层键在正常态固定为这九个,一个都不省略
const SCAN_KEYS = ['corrupted', 'reason', 'corruptedReasons', 'revision', 'legacy', 'unownedTasks', 'groups', 'configs', 'runs']
// 损坏态在九个键之上多带 legacyPath
const SCAN_CORRUPTED_KEYS = [...SCAN_KEYS, 'legacyPath']

const sortedKeys = (value) => Object.keys(value).sort()

// 本机 local 目标的 ID 由它绑定的 SDK 条目决定,设置里没绑 SDK 就是空参数
const LOCAL_TARGET_ID = targetIdOf('local', {})
const SETTINGS_WITH_LOCAL = {
  version: 1,
  targets: [{ targetId: LOCAL_TARGET_ID, type: 'local', name: '本机' }],
  sdks: [],
}
// 远端目标必须带 sshHost、image 与 cwd 三个承载参数
const REMOTE_PARAMS = { sshHost: 'no-such-host.invalid', image: 'alpine:3', cwd: '/work' }
const REMOTE_TARGET_ID = targetIdOf('docker-remote', REMOTE_PARAMS)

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

// 一个真实的工作区目录 + 真实的服务:scan 读的是磁盘上的两个文件
const withService = async (fn, { settings } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-contract-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  if (settings !== undefined) await writeFile(join(dataDir, 'settings.json'), JSON.stringify(settings), 'utf8')
  await writeFile(
    join(workspace, '.vscode', 'tasks.json'),
    JSON.stringify(
      {
        version: '2.0.0',
        tasks: [
          { label: '用户任务', type: 'shell', command: 'echo hi' },
          { label: '用户任务', type: 'shell', command: 'echo 第二个同名' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  )
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
  })
  try {
    await service.init()
    return await fn({ service, workspace, dataDir })
  } finally {
    await service.shutdown()
    await delay(50)
    await safeRm(dir)
  }
}

const tasksOf = async (workspace) => JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))

const supplementOf = async (workspace) => JSON.parse(await readFile(supplementPathOf(workspace), 'utf8'))

// ---- scan ----

test('契约:scan 正常态顶层键一个不少,且不多带损坏态才有的键', async () => {
  await withService(async ({ service, workspace }) => {
    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.ok, true, JSON.stringify(scan))
    assert.deepEqual(sortedKeys(scan).filter((key) => key !== 'ok'), [...SCAN_KEYS].sort())
    assert.equal(Object.hasOwn(scan, 'legacyPath'), false, '正常态没有 legacyPath')
    assert.equal(Object.hasOwn(scan, 'settingsCorrupted'), false, '设置没坏时没有 settingsCorrupted')
    assert.equal(scan.corrupted, false)
    assert.equal(scan.reason, null, 'corrupted 为假时 reason 是 null')
    assert.deepEqual(scan.corruptedReasons, [], 'corrupted 为假时 corruptedReasons 是空数组')
    assert.deepEqual(sortedKeys(scan.legacy), ['exists', 'migrated'])
    assert.equal(scan.legacy.exists, false)
    assert.equal(scan.legacy.migrated, false, '没有迁移记录就是未迁移,不假装已迁移')
    assert.ok(Array.isArray(scan.unownedTasks))
    assert.ok(Array.isArray(scan.groups))
    assert.ok(Array.isArray(scan.configs))
    assert.ok(Array.isArray(scan.runs))
  })
})

test('契约:scan 的 unownedTasks 按任务计数不去重且保持书写顺序', async () => {
  await withService(async ({ service, workspace }) => {
    const scan = await service.runAction('scan', {}, { workspace })
    // 两个同 label 的用户任务都要出现,顺序与文件里一致
    assert.deepEqual(scan.unownedTasks, ['用户任务', '用户任务'])
  })
})

test('契约:scan 里被配置认领的任务不出现在 unownedTasks', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: '用户任务', command: process.execPath, args: ['-e', '1'] } },
      { workspace },
    )
    // 与用户任务同名会被拒(label-taken),这里换一个不撞的名字再核对
    assert.equal(saved.ok, false)
    const other = await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: 'demo-svc', command: process.execPath, args: ['-e', '1'] } },
      { workspace },
    )
    assert.equal(other.ok, true, JSON.stringify(other))
    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.unownedTasks.includes('demo-svc'), false, '配置认领的任务不算未归属')
    // 用户自己那两个同名任务仍在
    assert.deepEqual(
      scan.unownedTasks.filter((label) => label === '用户任务'),
      ['用户任务', '用户任务'],
    )
  })
})

test('契约:scan 损坏态取值固定,legacyPath 只在迁移档出现', async () => {
  await withService(async ({ service, workspace }) => {
    // 补充文件是语法错误:文件级损坏
    await writeFile(supplementPathOf(workspace), '{ 这不是 JSON', 'utf8')
    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.ok, true, '损坏不返回错误')
    assert.equal(scan.corrupted, true)
    assert.equal(scan.reason, 'syntax-error', '文件级损坏排第一')
    assert.deepEqual(Object.keys(scan).sort().filter((key) => key !== 'ok'), [...SCAN_KEYS].sort(), '文件级损坏不带 legacyPath')
    assert.deepEqual(scan.corruptedReasons, ['syntax-error'])
    assert.equal(scan.revision, null)
    assert.deepEqual(scan.configs, [])
    assert.deepEqual(scan.groups, [])
    // tasks.json 还能解析:未归属任务照常给出
    assert.deepEqual(scan.unownedTasks, ['用户任务', '用户任务'], '任务文件能解析时照常给出')
    assert.ok(Array.isArray(scan.runs), 'runs 照常给出')
  })
})

test('契约:scan 损坏态但任务文件解析不了时 unownedTasks 为空数组', async () => {
  await withService(async ({ service, workspace }) => {
    await writeFile(supplementPathOf(workspace), '{ 坏', 'utf8')
    await writeFile(join(workspace, '.vscode', 'tasks.json'), '{ 坏的 too', 'utf8')
    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.corrupted, true)
    assert.deepEqual(scan.unownedTasks, [], '任务文件解析不了时给空数组')
    assert.equal(scan.reason, 'syntax-error')
  })
})

test('契约:scan 已迁移时 legacy.migrated 为真且不看旧文件在不在', async () => {
  await withService(async ({ service, workspace }) => {
    await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: 'demo-svc', command: process.execPath, args: ['-e', '1'] } },
      { workspace },
    )
    // 在账本里写下一条带源指纹的迁移记录(r24 L290:globalIds 是字符串数组)
    const supplement = await supplementOf(workspace)
    supplement.migration = { sourceFingerprint: 'a'.repeat(64), completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] }
    await writeFile(supplementPathOf(workspace), `${JSON.stringify(supplement, null, 2)}\n`, 'utf8')
    const scan = await service.runAction('scan', {}, { workspace })
    assert.equal(scan.ok, true, JSON.stringify(scan))
    assert.deepEqual(scan.legacy, { exists: false, migrated: true }, '有源指纹即视为已迁移,旧文件不在也一样')
  })
})

test('契约:scan 任务文件里没有任务时 unownedTasks 是空数组', async () => {
  await withService(async ({ service, workspace }) => {
    const tasks = await tasksOf(workspace)
    await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: tasks.tasks.slice(0, 0) }), 'utf8')
    const scan = await service.runAction('scan', {}, { workspace })
    assert.deepEqual(scan.unownedTasks, [])
  })
})

test('契约:scan 的 legacy 在账本还没有迁移记录时为未迁移', async () => {
  await withService(async ({ service, workspace }) => {
    // 起点:账本还不存在,也没有任何旧配置。这一步只读,不写盘
    const before = await service.runAction('scan', {}, { workspace })
    assert.equal(before.ok, true, JSON.stringify(before))
    assert.deepEqual(before.legacy, { exists: false, migrated: false }, '没有迁移记录就是未迁移')

    // 首次写入会顺手补上迁移记录(第 3 节 L251 的「首次访问」),之后就是已迁移
    const saved = await service.runAction(
      'config.save',
      { configuration: { configId: 'demo', label: 'demo-svc', command: process.execPath, args: ['-e', '1'] } },
      { workspace },
    )
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const after = await service.runAction('scan', {}, { workspace })
    assert.equal(after.legacy.migrated, true, '写过盘就有迁移记录')
  })
})

test('契约:scan 在全局设置损坏时带 settingsCorrupted 且每条配置 reason 为 settings-corrupted', async () => {
  await withService(
    async ({ service, workspace, dataDir }) => {
      const saved = await service.runAction(
        'config.save',
        { configuration: { configId: 'demo', label: 'demo-svc', command: process.execPath, args: ['-e', '1'], targetId: LOCAL_TARGET_ID } },
        { workspace },
      )
      assert.equal(saved.ok, true, JSON.stringify(saved))
      // 再把设置文件写坏
      await writeFile(join(dataDir, 'settings.json'), '{ 坏的设置', 'utf8')
      const scan = await service.runAction('scan', {}, { workspace })
      assert.equal(scan.ok, true, '设置损坏不改变 scan 的成功或失败')
      assert.equal(scan.settingsCorrupted, true)
      assert.deepEqual(sortedKeys(scan).filter((key) => key !== 'ok'), [...SCAN_KEYS, 'settingsCorrupted'].sort())
      assert.equal(scan.configs.length, 1)
      for (const config of scan.configs) {
        assert.equal(config.runnable, false, '设置损坏时不可运行')
        assert.equal(config.reason, 'settings-corrupted')
      }
    },
    { settings: SETTINGS_WITH_LOCAL },
  )
})

// ---- environments ----

test('契约:environments 的 wsl 与 docker 两段都带 reason', async () => {
  await withService(async ({ service }) => {
    const environments = await service.runAction('environments', {}, {})
    assert.equal(environments.ok, true, JSON.stringify(environments))
    assert.deepEqual(sortedKeys(environments).filter((key) => key !== 'ok'), ['docker', 'remote', 'wsl'])
    assert.equal(Object.hasOwn(environments.wsl, 'reason'), true, 'wsl 段必须带 reason')
    assert.equal(Object.hasOwn(environments.docker, 'reason'), true, 'docker 段必须带 reason')
    assert.ok(Array.isArray(environments.wsl.distros))
    // 可用时 reason 为 null,不可用时是原因字符串
    for (const section of [environments.wsl, environments.docker]) {
      assert.equal(typeof section.available, 'boolean')
      if (section.available === true) assert.equal(section.reason, null, '可用时 reason 为 null')
      else assert.equal(typeof section.reason, 'string')
    }
    assert.deepEqual(sortedKeys(environments.wsl), ['available', 'distros', 'reason'])
  })
})

test('契约:environments 的 remote 段每项都带 reason 且可用时为 null', async () => {
  const settings = {
    version: 1,
    targets: [{ targetId: REMOTE_TARGET_ID, type: 'docker-remote', name: '远端', ...REMOTE_PARAMS }],
    sdks: [],
  }
  await withService(
    async ({ service }) => {
      const environments = await service.runAction('environments', {}, {})
      assert.equal(environments.ok, true, JSON.stringify(environments))
      assert.ok(Array.isArray(environments.remote))
      assert.equal(environments.remote.length, 1)
      const item = environments.remote[0]
      assert.deepEqual(sortedKeys(item), ['available', 'reason', 'targetId', 'targetLabel'], 'remote 每项的键固定')
      assert.equal(item.targetId, REMOTE_TARGET_ID)
      assert.equal(item.targetLabel, '远端')
      if (item.available === true) {
        assert.equal(item.reason, null, '可用时 reason 为 null')
      } else {
        assert.ok(['ssh-unreachable', 'ssh-auth-failed', 'docker-missing'].includes(item.reason), `原因取值封闭,实际 ${item.reason}`)
      }
    },
    { settings },
  )
})
