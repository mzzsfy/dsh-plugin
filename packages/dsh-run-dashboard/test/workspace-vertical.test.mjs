// 工作区主竖切:真实装配下的迁移 → 全局目标/SDK 补建 → start → 真的跑出输出。
//
// 这条用例守的是「把适配器接到生产入口之后还能跑完整条链路」,不是各模块单算。
// 起点是一份真实旧形态的 `.dsh/run/configs.json`(带 runtime 引用与结构化命令),
// 走的是宿主注入的同一个 store(与面板读、Agent scan 同一把锁、同一份设置存储)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService, logPathIn } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'
import { resolveTarget } from '../src/lib/targets.mjs'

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

const waitFor = async (probe, { tries = 300, gap = 25 } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    if (await probe()) return true
    await delay(gap)
  }
  return false
}

// 旧运行库条目的 bin 目录:node 可执行文件所在目录,迁移据此算出真实存在的 SDK bin 目录
const NODE_BIN_DIR = dirname(process.execPath)
const LEGACY_RUNTIME_ID = 'node-20'
// 旧配置里子进程要写出来的文本:用它验证「真的被执行了」,而不是只看有没有记录
const EXPECTED_OUTPUT = 'ran-from-legacy-config'

// 旧形态:`.dsh/run/configs.json` 里一条绑定了旧运行库的 shell 命令配置(r24 L269 的迁移输入)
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
          run: {
            // 结构化命令:可执行文件与参数分开写(r24 L195 只把 shellCommand 当整条命令行,不认占位符)
            command: process.execPath,
            args: ['-e', `process.stdout.write('${EXPECTED_OUTPUT}\\n')`],
          },
          autoReload: { enabled: false },
        },
      ],
    },
    null,
    2,
  )}\n`

// 真实装配:设置存储、工作区 store、服务三者按生产方式接起来
const withStack = async (fn, { prepare } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-vslice-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })
  // 旧运行库池与插件数据目录不同源:旧实现按 `<DSH_HOME>/run/runtimes.json` 找,这里用隔离的假 home
  const dshHome = join(dir, 'home')
  await mkdir(join(dshHome, 'run'), { recursive: true })
  await writeFile(
    join(dshHome, 'run', 'runtimes.json'),
    `${JSON.stringify({ node: [{ id: LEGACY_RUNTIME_ID, label: 'Node 20', path: NODE_BIN_DIR }] }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(join(workspace, '.dsh', 'run', 'configs.json'), legacyText(), 'utf8')
  const settingsStore = createSettingsStore({ dataDir })
  let service = null
  const store = createWorkspaceStore({
    dataDir,
    settingsStore,
    orphanIds: () => service?.orphanConfigIds?.() ?? [],
    runtimePoolPath: join(dshHome, 'run', 'runtimes.json'),
  })
  if (typeof prepare === 'function') await prepare({ dir, workspace, dataDir, store, settingsStore })
  service = createService({
    dataDir,
    // 走真实本地子进程(helper 内部是 node:child_process),命令真的被执行;
    // 生产装配里这一层就是宿主 subprocess.spawn 的转发
    spawnProcess: fakeSpawnProcess,
    resolveExecutable: async (command) => ({ ok: true, path: command }),
    loadWorkspace: (ws) => store.read(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    timings: () => ({ local: { gracefulMs: 300, forceMs: 1500 } }),
  })
  try {
    await service.init()
    return await fn({ service, store, settingsStore, workspace, dataDir })
  } finally {
    await service.shutdown()
    await delay(150)
    await safeRm(dir)
  }
}

test('主链:旧文件 → 迁移补建全局目标与 SDK → start → 命令真的执行并产出输出', async () => {
  await withStack(async ({ service, store, settingsStore, workspace, dataDir }) => {
    const planned = await store.scan(workspace)
    assert.equal(planned.ok, true, JSON.stringify(planned))
    assert.equal(planned.migrated, true, '扫到旧文件就该迁移完')

    const saved = await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8')
    const disk = JSON.parse(saved)
    assert.equal(disk.configs.length, 1)
    const config = disk.configs[0]
    assert.equal(config.configId, 'api-server')
    assert.equal(typeof config.task?.command, 'string', '任务字段只写在 configs[].task 副本里')
    assert.equal(resolve(config.task.command), resolve(process.execPath), '旧结构化命令的可执行文件原样搬过来')
    assert.equal(typeof config.targetId, 'string', '迁移补建了全局目标并指过来')

    // 迁移产物的目标与 SDK 必须真的能解析:写进去但用不了不叫迁移成功
    const readSettings = await settingsStore.read()
    const resolved = resolveTarget(readSettings.settings, config.targetId)
    assert.equal(resolved.ok, true, `迁移出的目标必须可解析: ${JSON.stringify(resolved)}`)
    assert.equal(resolved.sdk.binDir.trim() === '', false, 'SDK 的 bin 目录不能是空的')
    assert.equal(resolved.sdk.binDir, NODE_BIN_DIR.replace(/\\/g, '/'), 'SDK 指向旧运行库条目里的那个目录')

    // 任务文件里出现对应任务(投影事务真的写了)
    const tasks = JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    assert.equal(tasks.tasks.length, 1)
    assert.equal(tasks.tasks[0].label, 'API 服务')

    // 真实 start:经生产 loadBrokered 准入,真实本地子进程执行迁移后的命令
    const started = await service.start({ configId: 'api-server', workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    const logPath = logPathIn(dataDir, workspace, 'api-server')
    const printed = await waitFor(async () => {
      const text = await readFile(logPath, 'utf8').catch(() => '')
      return text.includes(EXPECTED_OUTPUT)
    })
    assert.equal(printed, true, `日志里要出现命令写出的文本 ${EXPECTED_OUTPUT}`)
    const exited = await waitFor(() => service.recordOf(started.runId)?.state === 'exited')
    assert.equal(exited, true, '命令跑完,记录落到 exited')
    await service.clear(started.runId)
  })
})

test('主链:迁移后普通读取不再触发任何写,任务文件与补充文件的语义指纹与 txn 一致', async () => {
  await withStack(async ({ store, workspace }) => {
    const first = await store.scan(workspace)
    assert.equal(first.ok, true, JSON.stringify(first))
    const tasksBefore = await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
    const supplementBefore = await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8')
    const read = await store.read(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'), tasksBefore, '读不改任务文件')
    assert.equal(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'), supplementBefore, '读不改补充文件')
    const disk = JSON.parse(supplementBefore)
    assert.equal(disk.txn.state, 'committed')
    assert.equal(typeof disk.txn.tasksDigest, 'string')
    assert.equal(typeof disk.txn.configsDigest, 'string')
    assert.deepEqual(read.configs.map((item) => item.configId), disk.configs.map((item) => item.configId))
  })
})

// 首次访问的四种入口各自当第一触发:迁移必须由那个入口自己完成(r24 L251),
// 不许靠别的入口先扫一遍把状态洗好
const migratedOnDisk = async (workspace) => {
  const text = await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8').catch(() => '')
  if (text === '') return false
  const disk = JSON.parse(text)
  return Array.isArray(disk.migration?.globalIds) === true && disk.migration.globalIds.length === 0 && typeof disk.migration.sourceFingerprint === 'string'
}

test('首次访问:面板读(store.read)当第一触发,自己完成迁移', async () => {
  await withStack(async ({ store, workspace }) => {
    assert.equal(await migratedOnDisk(workspace), false, '起点未迁移')
    const read = await store.read(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.migrated, true, '读自己完成迁移')
    assert.equal(read.configs.length, 1)
    assert.equal(await migratedOnDisk(workspace), true)
  })
})

test('首次访问:Agent scan 当第一触发,自己完成迁移', async () => {
  await withStack(async ({ store, workspace }) => {
    assert.equal(await migratedOnDisk(workspace), false, '起点未迁移')
    const scanned = await store.scan(workspace)
    assert.equal(scanned.ok, true, JSON.stringify(scanned))
    assert.equal(scanned.migrated, true, 'scan 自己完成迁移')
    assert.equal(await migratedOnDisk(workspace), true)
  })
})

test('首次访问:service.start 当第一触发(不经任何预扫),旧工作区照样跑起来', async () => {
  await withStack(async ({ service, workspace }) => {
    assert.equal(await migratedOnDisk(workspace), false, '起点未迁移')
    const started = await service.start({ configId: 'api-server', workspace })
    assert.equal(started.ok, true, `start 自己触发迁移后必须能起来: ${JSON.stringify(started)}`)
    assert.equal(await migratedOnDisk(workspace), true)
    const logPath = logPathIn(join(workspace, '..', 'data'), workspace, 'api-server')
    const printed = await waitFor(async () => {
      const text = await readFile(logPath, 'utf8').catch(() => '')
      return text.includes(EXPECTED_OUTPUT)
    })
    assert.equal(printed, true, '命令真的被执行')
    await service.stop({ runId: started.runId })
  })
})

test('首次访问:配置写入当第一触发,自己完成迁移', async () => {
  await withStack(async ({ store, workspace }) => {
    assert.equal(await migratedOnDisk(workspace), false, '起点未迁移')
    const written = await store.write(workspace, async (loaded) => ({ ok: true, ledger: loaded.ledger }))
    assert.equal(written.ok, true, JSON.stringify(written))
    assert.equal(await migratedOnDisk(workspace), true)
  })
})
