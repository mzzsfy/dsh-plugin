// 旧配置迁移(第 3 节 L208-297、L83)的场景。
//
// 旧发布格式的事实全部取自 git show 只读核实的历史实物:
//   d25662d / ef74328 的 src/lib/config.mjs(旧 `.dsh/run/configs.json`,JSONC,`{version:'1',configurations:[...]}`)、
//   environment.mjs(五种 environment.kind)、runtime.mjs(运行库池按 kind 分组,条目 `{id,label,path}`,
//   配置里 `runtime` 是条目 id 而不是路径)、command.mjs 与 routes.mjs(shellCommand 是完整命令行;缺省 cwd 是 `${workspace}`)。
// 所有夹具都在系统临时目录,绝不接触生产 profile。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CRASH_POINT, migrateWorkspace } from '../src/lib/migration.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { tasksFingerprintOf } from '../src/lib/config-editor.mjs'
import { parseTasksText } from '../src/lib/jsonc.mjs'

const sha256Of = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

// 工位:工作区根 + 独占的数据目录(全局设置、运行库池、留档都在这里),每个用例独立
async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rd-mig-'))
  const workspace = join(dir, 'ws')
  await mkdir(workspace, { recursive: true })
  const paths = {
    dir,
    workspace,
    dataDir: join(dir, 'data'),
    legacyPath: join(workspace, '.dsh', 'run', 'configs.json'),
    tasksPath: join(workspace, '.vscode', 'tasks.json'),
    supplementPath: join(workspace, '.vscode', 'dsh-tasks.json'),
    archivePath: join(workspace, '.vscode', 'dsh-tasks.pre-migration.json'),
    settingsPath: join(dir, 'data', 'settings.json'),
    runtimePoolPath: join(dir, 'data', 'run', 'runtimes.json'),
  }
  // 真实设置存储:全局设置写入锁在它内部,迁移只经它补建
  paths.store = createSettingsStore({ dataDir: paths.dataDir })
  paths.migrate = (over = {}) =>
    migrateWorkspace({ workspace, dataDir: paths.dataDir, settingsStore: paths.store, runtimePoolPath: null, ...over })
  try {
    return await fn(paths)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

// ---------- 夹具 ----------

const legacyText = (configurations, { version = '1', comments = true } = {}) => {
  const body = JSON.stringify({ version, configurations }, null, 2)
  return comments ? `// 旧版运行看板配置\n${body}\n` : body
}

// 规范格:旧文件顶层带 configs,一律是合法 JSON(不带注释)
const canonicalText = (configs) => JSON.stringify({ version: 1, configs }, null, 2)

const writeLegacy = async (paths, text) => {
  await mkdir(join(paths.workspace, '.dsh', 'run'), { recursive: true })
  await writeFile(paths.legacyPath, text, 'utf8')
  return text
}

const writeTasks = async (paths, text) => {
  await mkdir(join(paths.workspace, '.vscode'), { recursive: true })
  await writeFile(paths.tasksPath, text, 'utf8')
}

const writeSupplement = async (paths, ledger) => {
  await mkdir(join(paths.workspace, '.vscode'), { recursive: true })
  await writeFile(paths.supplementPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
}

// 旧运行库池:按 kind 分组(L267 的实证形态,id 与 path 是两个字段)
const writeRuntimePool = async (paths, pool) => {
  await mkdir(join(paths.dataDir, 'run'), { recursive: true })
  await writeFile(paths.runtimePoolPath, `${JSON.stringify(pool, null, 2)}\n`, 'utf8')
}

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
const readTasksOf = async (paths) => {
  const parsed = parseTasksText(await readFile(paths.tasksPath, 'utf8'))
  assert.equal(parsed.ok, true)
  return parsed.value.tasks ?? []
}

// 旧格式最小样本:local 环境 + 结构化命令
const legacyEntry = (over = {}) => ({
  id: 'api',
  name: 'API 服务',
  run: { command: 'node', args: ['server.js'] },
  ...over,
})

// 同一份旧文件里多条配置:名字各不相同,避免撞名噪音
const legacyEntries = (entries) => entries.map((entry, index) => legacyEntry({ id: `c${index + 1}`, name: `配置 ${index + 1}`, ...entry }))

const expectNoWrite = async (paths) => {
  await assert.rejects(readFile(paths.tasksPath, 'utf8'), '任务文件不得被写')
  await assert.rejects(readFile(paths.supplementPath, 'utf8'), '补充文件不得被写')
  await assert.rejects(readFile(paths.settingsPath, 'utf8'), '全局设置不得被写')
}

// ---------- 六格与补丁规则 ----------

test('迁移入口六格:旧文件可解析而补充文件不存在时走完三步,目标与 SDK 真实落盘', async () => {
  await withWorkspace(async (paths) => {
    const text = await writeLegacy(paths, legacyText([legacyEntry()]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'migrated')
    assert.equal(result.migration.sourceFingerprint, sha256Of(text))
    assert.deepEqual(result.migration.globalIds, [])
    // 第一步产物
    const tasks = await readTasksOf(paths)
    assert.deepEqual(tasks.map((task) => task.label), ['API 服务'])
    // 第二步产物
    const ledger = await readJson(paths.supplementPath)
    assert.deepEqual(ledger.configs.map((config) => config.configId), ['api'])
    assert.equal(ledger.migration.sourceFingerprint, result.migration.sourceFingerprint)
    assert.deepEqual(ledger.migration.globalIds, [])
    // txn 的两个指纹与保存路径同一事实源
    assert.equal(ledger.txn.tasksDigest, tasksFingerprintOf(tasks))
    assert.equal(typeof ledger.txn.configsDigest, 'string')
    // 第三步产物:目标与 SDK 真实存在,且配置的引用指向它们
    const settings = await readJson(paths.settingsPath)
    assert.equal(settings.targets.length, 1)
    assert.equal(settings.sdks.length, 1)
    assert.equal(ledger.configs[0].targetId, settings.targets[0].targetId)
    assert.equal(settings.targets[0].sdkId, settings.sdks[0].sdkId)
    // 旧文件只读备份:字节一个不差
    assert.equal(await readFile(paths.legacyPath, 'utf8'), text)
  })
})

test('迁移幂等:同一工作区连跑两次,第二次什么都不做', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const first = await paths.migrate()
    assert.equal(first.ok, true, JSON.stringify(first))
    const tasksBefore = await readFile(paths.tasksPath, 'utf8')
    const supplementBefore = await readFile(paths.supplementPath, 'utf8')
    const settingsBefore = await readFile(paths.settingsPath, 'utf8')

    const second = await paths.migrate()

    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(second.action, 'none')
    // 旧文件还在但内容与记录一致:不提示忽略
    assert.equal(second.legacy.migrated, true)
    assert.equal(await readFile(paths.tasksPath, 'utf8'), tasksBefore)
    assert.equal(await readFile(paths.supplementPath, 'utf8'), supplementBefore)
    assert.equal(await readFile(paths.settingsPath, 'utf8'), settingsBefore)
  })
})

test('迁移入口六格:残留对得上就只补补充文件,账本原样保留', async () => {
  await withWorkspace(async (paths) => {
    const text = await writeLegacy(paths, legacyText([legacyEntry()]))
    // 上次迁移写完 tasks.json 还没写补充文件时崩溃:账本是空的那个
    await writeTasks(
      paths,
      `${JSON.stringify({ version: '2.0.0', tasks: [{ label: 'API 服务', type: 'process', command: 'node', args: ['server.js'] }] }, null, 2)}\n`,
    )
    await writeSupplement(paths, { version: 1, retiredIds: ['gone'], configs: [] })
    const before = await readFile(paths.tasksPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'supplement-only')
    assert.equal(await readFile(paths.tasksPath, 'utf8'), before)
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.migration.sourceFingerprint, sha256Of(text))
    assert.deepEqual(ledger.retiredIds, ['gone'])
    assert.deepEqual(ledger.configs.map((config) => config.configId), ['api'])
    assert.equal(ledger.txn.seq, 1)
  })
})

test('L281:账本非空且旧配置与现存任务同名时判撞名,不接管、不覆盖账本', async () => {
  await withWorkspace(async (paths) => {
    // 工作区在正常使用:账本里有配置、任务文件里有同名任务,旧文件里的同名配置是「新配的」,不是残留
    const kept = { configId: 'kept', label: '保留的配置', task: { taskLabel: '保留的配置', command: 'node', args: ['kept.js'] }, order: 0 }
    await writeTasks(
      paths,
      `${JSON.stringify({
        version: '2.0.0',
        tasks: [
          { label: '保留的配置', type: 'process', command: 'node', args: ['kept.js'] },
          { label: 'API 服务', type: 'process', command: 'node', args: ['server.js'] },
        ],
      }, null, 2)}\n`,
    )
    await writeSupplement(paths, { version: 1, retiredIds: ['gone'], configs: [kept] })
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const tasksBefore = await readFile(paths.tasksPath, 'utf8')
    const supplementBefore = await readFile(paths.supplementPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-collision')
    assert.equal(result.collisions[0].label, 'API 服务')
    assert.equal(await readFile(paths.tasksPath, 'utf8'), tasksBefore)
    assert.equal(await readFile(paths.supplementPath, 'utf8'), supplementBefore)
  })
})

test('L281:账本非空且旧配置与现存任务不同名时正常追加,现账本原样保留', async () => {
  await withWorkspace(async (paths) => {
    const kept = { configId: 'kept', label: '保留的配置', task: { taskLabel: '保留的配置', command: 'node', args: ['kept.js'] }, order: 0 }
    await writeTasks(
      paths,
      `${JSON.stringify({ version: '2.0.0', tasks: [{ label: '保留的配置', type: 'process', command: 'node', args: ['kept.js'] }] }, null, 2)}\n`,
    )
    await writeSupplement(paths, { version: 1, retiredIds: ['gone'], configs: [kept] })
    const text = await writeLegacy(paths, legacyText([legacyEntry()]))

    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    // 用户那条原样保留,旧文件那条追加在后
    assert.deepEqual(ledger.configs.map((config) => config.configId).sort(), ['api', 'kept'])
    assert.deepEqual(ledger.retiredIds, ['gone'])
    assert.equal(ledger.migration.sourceFingerprint, sha256Of(text))
    const tasks = await readTasksOf(paths)
    assert.deepEqual(tasks.map((task) => task.label).sort(), ['API 服务', '保留的配置'])
  })
})

test('迁移入口六格:旧文件不能解析、补充文件不存在时迁移失败且不写任何文件', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, '{ "version": "1", "configurations": [ }')
    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    assert.equal(result.legacyPath, paths.legacyPath)
    await expectNoWrite(paths)
    assert.equal(await readFile(paths.legacyPath, 'utf8'), '{ "version": "1", "configurations": [ }')
  })
})

test('迁移入口六格:旧文件不能解析、补充文件存在时仍判迁移失败', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, 'not json at all')
    await writeTasks(paths, '{"version":"2.0.0","tasks":[]}\n')
    await writeSupplement(paths, { version: 1, retiredIds: [], configs: [] })
    const tasksBefore = await readFile(paths.tasksPath, 'utf8')
    const supplementBefore = await readFile(paths.supplementPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    assert.equal(await readFile(paths.tasksPath, 'utf8'), tasksBefore)
    assert.equal(await readFile(paths.supplementPath, 'utf8'), supplementBefore)
  })
})

test('迁移入口六格:旧文件与补充文件都不存在时不迁移、不补迁移记录', async () => {
  await withWorkspace(async (paths) => {
    const result = await paths.migrate()

    assert.equal(result.ok, true)
    assert.equal(result.action, 'none')
    assert.equal(result.migration, null)
    assert.equal(result.legacy.exists, false)
    await assert.rejects(readFile(paths.tasksPath, 'utf8'))
    await assert.rejects(readFile(paths.supplementPath, 'utf8'))
  })
})

test('迁移入口六格:旧文件不存在而补充文件有 configs 时补 sourceFingerprint 为 null 的记录', async () => {
  await withWorkspace(async (paths) => {
    await writeSupplement(paths, {
      version: 1,
      retiredIds: [],
      configs: [{ configId: 'api', label: 'API', task: { taskLabel: 'API', command: 'node' }, order: 0 }],
    })
    const before = await readFile(paths.supplementPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, true)
    assert.equal(result.action, 'migration-record')
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.migration.sourceFingerprint, null)
    assert.deepEqual(ledger.migration.globalIds, [])
    const beforeLedger = JSON.parse(before)
    assert.deepEqual(ledger.configs, beforeLedger.configs)
    assert.deepEqual(ledger.txn, beforeLedger.txn)
  })
})

// ---------- 零写:文件级损坏与不可读夹具(L208-L226) ----------

test('零写:补充文件语法坏时不迁移、不写任何文件', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    await mkdir(join(paths.workspace, '.vscode'), { recursive: true })
    await writeFile(paths.supplementPath, '{ "version": 1, "configs": [ }', 'utf8')
    const supplementBefore = await readFile(paths.supplementPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'syntax-error')
    assert.equal(await readFile(paths.supplementPath, 'utf8'), supplementBefore)
    await assert.rejects(readFile(paths.tasksPath, 'utf8'))
  })
})

test('零写:补充文件缺 configs 不洗成空账本,按 shape-invalid 且不改文件', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    await mkdir(join(paths.workspace, '.vscode'), { recursive: true })
    const original = `${JSON.stringify({ version: 1, retiredIds: [] }, null, 2)}\n`
    await writeFile(paths.supplementPath, original, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'shape-invalid')
    assert.equal(await readFile(paths.supplementPath, 'utf8'), original, '读不懂就当损坏,不填平')
    await assert.rejects(readFile(paths.tasksPath, 'utf8'))
  })
})

test('零写:补充文件 configs 不是数组同样是 shape-invalid,不覆盖', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    await writeSupplement(paths, { version: 1, configs: { api: { label: 'API' } } })
    const before = await readFile(paths.supplementPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'shape-invalid')
    assert.equal(await readFile(paths.supplementPath, 'utf8'), before)
  })
})

test('零写:任务文件语法坏时不覆盖用户文件', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    await mkdir(join(paths.workspace, '.vscode'), { recursive: true })
    await writeFile(paths.tasksPath, '{ "version": "2.0.0", "tasks": [ }', 'utf8')
    const tasksBefore = await readFile(paths.tasksPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'syntax-error')
    assert.equal(await readFile(paths.tasksPath, 'utf8'), tasksBefore)
    await assert.rejects(readFile(paths.supplementPath, 'utf8'))
  })
})

test('零写:.vscode 是文件不是目录时按 storage-path-invalid,不动任何东西', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    await writeFile(join(paths.workspace, '.vscode'), 'not a dir', 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'storage-path-invalid')
    assert.equal(await readFile(join(paths.workspace, '.vscode'), 'utf8'), 'not a dir')
  })
})

// ---------- 规范格:configs 是旧配置数组,不是已迁移的账本(L285) ----------

test('规范格:configs 存在但不是数组按迁移失败,不静默当空账本', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, JSON.stringify({ version: 1, configs: { api: { label: 'API' } } }))
    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    assert.match(result.detail, /configs/u)
    await expectNoWrite(paths)
  })
})

test('规范格:configs 是旧配置数组时走同一条转换流程,不吃旧 configurations', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(
      paths,
      JSON.stringify({
        version: 1,
        configurations: [{ id: 'stale', name: '不该出现', run: { command: 'stale' } }],
        configs: [
          { id: 'web', label: 'Web', command: 'npm', args: ['run', 'dev'], cwd: 'apps/web', env: { PORT: '3000' }, type: 'local', runtime: 'node-20' },
        ],
      }),
    )
    await writeRuntimePool(paths, { node: [{ id: 'node-20', label: 'node 20', path: 'C:/tools/node20' }] })
    const result = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.deepEqual(ledger.configs.map((config) => config.configId), ['web'])
    assert.equal(ledger.configs[0].label, 'Web')
    assert.equal(ledger.configs[0].task.command, 'npm')
    assert.deepEqual(ledger.configs[0].task.args, ['run', 'dev'])
    assert.equal(ledger.configs[0].task.options.cwd, 'apps/web')
    assert.deepEqual(ledger.configs[0].task.options.env, { PORT: '3000' })
    // 规范格也要建目标与 SDK:runtime 是池里的条目 id,不是路径
    const settings = await readJson(paths.settingsPath)
    assert.equal(settings.targets.length, 1)
    assert.equal(settings.sdks[0].binDir, 'C:/tools/node20')
    assert.equal(ledger.configs[0].targetId, settings.targets[0].targetId)
  })
})

test('规范格:configs 里的坏条目按同一条降级规则报告,不整份失败', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, canonicalText([
      { id: 'nolang', command: 'node' },
      { id: 'nocommand', label: '没有命令' },
      { id: 'ok', label: '正常', command: 'node', args: ['a.js'] },
    ]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    // 缺名称用 id 当显示名;缺命令不跳过
    assert.deepEqual(ledger.configs.map((config) => config.label), ['nolang', '没有命令', '正常'])
    assert.equal(ledger.configs[1].task.command, '')
    const codes = result.degraded.map((item) => item.code).sort()
    assert.deepEqual(codes, ['command-missing', 'label-missing'])
  })
})

test('规范格:configs 是空数组时走空迁移', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, canonicalText([]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.deepEqual(ledger.configs, [])
    const tasks = await readTasksOf(paths)
    assert.deepEqual(tasks, [])
  })
})

test('规范格:同时有 configs 与 configurations 时以 configs 为准', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(
      paths,
      JSON.stringify({ version: 1, configs: [], configurations: [{ id: 'stale', run: { command: 'stale' } }] }),
    )
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.deepEqual(ledger.configs, [], 'configs 为空就是空迁移,不看 configurations')
  })
})

// ---------- 旧 configurations 签名:JSONC 只读识别 ----------

test('旧签名:JSONC 注释与尾逗号不算解析失败', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(
      paths,
      '// 旧配置\n{\n  "version": "1",\n  "configurations": [\n    { "id": "api", "name": "API 服务", "run": { "command": "node", "args": ["server.js"] } },\n  ],\n}\n',
    )
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.deepEqual(ledger.configs.map((config) => config.configId), ['api'])
  })
})

test('旧签名:configurations 不是数组按迁移失败', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, JSON.stringify({ version: '1', configurations: { api: {} } }))
    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    await expectNoWrite(paths)
  })
})

test('旧签名:单条配置不是对象按迁移失败,不静默丢弃', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, JSON.stringify({ version: '1', configurations: ['nope'] }))
    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    await expectNoWrite(paths)
  })
})

// ---------- 配置 ID ----------

test('配置 ID 沿用旧文件里的值', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ id: 'my-api' })]))
    await paths.migrate()
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.configs[0].configId, 'my-api')
  })
})

test('配置 ID 形状不合法时生成新 ID,且稳定可恢复', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ id: 'bad id!' })]))
    await paths.migrate()
    const ledger = await readJson(paths.supplementPath)
    const generated = ledger.configs[0].configId
    assert.match(generated, /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u)

    // 另起一个干净工作区,同一份旧文件得到同一个 ID
    const other = join(paths.dir, 'ws-clone')
    await mkdir(join(other, '.dsh', 'run'), { recursive: true })
    await writeFile(join(other, '.dsh', 'run', 'configs.json'), await readFile(paths.legacyPath, 'utf8'), 'utf8')
    const dataDirClone = join(paths.dir, 'data-clone')
    const clone = await migrateWorkspace({
      workspace: other,
      dataDir: dataDirClone,
      settingsStore: createSettingsStore({ dataDir: dataDirClone }),
      runtimePoolPath: null,
    })
    assert.equal(clone.ok, true, JSON.stringify(clone))
    const cloneLedger = await readJson(join(other, '.vscode', 'dsh-tasks.json'))
    assert.equal(cloneLedger.configs[0].configId, generated, '生成规则只由输入决定')
  })
})

test('配置 ID:缺 id 时生成,label 也缺时显示名用生成的新 ID', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([{ run: { command: 'node' } }]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.configs[0].label, ledger.configs[0].configId)
    assert.deepEqual(result.degraded.map((item) => item.code), ['label-missing'])
  })
})

test('配置 ID:两条旧配置 id 相同按迁移失败,不写任何文件', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText(legacyEntries([{ id: 'dup' }, { id: 'dup' }])))
    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    assert.match(result.detail, /同一个 ID|ID 相同/u)
    await expectNoWrite(paths)
  })
})

// ---------- 目标与环境 ----------

test('目标:旧 environment.kind 一对一映射为全局静态目标', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText(legacyEntries([
      { environment: { kind: 'wslc', image: 'node:22', workdir: '/app' } },
      { environment: { kind: 'wsl-bare', distro: 'Ubuntu' } },
      { environment: { kind: 'docker-local', image: 'node:22', ports: [{ host: 3000, container: 3000 }] } },
      { environment: { kind: 'docker-remote', image: 'node:22', host: 'user@server' } },
    ])))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const settings = await readJson(paths.settingsPath)
    assert.deepEqual(settings.targets.map((target) => target.type).sort(), ['docker-local', 'docker-remote', 'wsl-bare', 'wslc'])
    assert.equal(settings.sdks.length, 0, 'WSL 与 Docker 不引用本机 SDK')
    const ledger = await readJson(paths.supplementPath)
    for (const config of ledger.configs) {
      assert.equal(settings.targets.some((target) => target.targetId === config.targetId), true)
    }
  })
})

test('目标:同参数目标已存在时复用,不重复建、不覆盖', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ environment: { kind: 'wslc', image: 'node:22' } })]))
    const first = await paths.migrate()
    assert.equal(first.ok, true, JSON.stringify(first))
    const settingsBefore = await readJson(paths.settingsPath)
    // 用户改过目标的名字:迁移再来一次不得覆盖它
    settingsBefore.targets[0].name = '我改的名字'
    await writeFile(paths.settingsPath, `${JSON.stringify(settingsBefore, null, 2)}\n`, 'utf8')

    // 清掉迁移记录模拟「同一份旧文件重新迁一次」
    const ledger = await readJson(paths.supplementPath)
    await rm(paths.supplementPath)
    await rm(paths.tasksPath)
    const second = await paths.migrate()
    assert.equal(second.ok, true, JSON.stringify(second))

    const settingsAfter = await readJson(paths.settingsPath)
    assert.equal(settingsAfter.targets.length, 1, '同参数目标复用,不重复建')
    assert.equal(settingsAfter.targets[0].name, '我改的名字', '已存在的条目一个字节不动')
    void ledger
  })
})

test('目标:不覆盖用户改过的 SDK 条目', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ runtime: 'node-20' })]))
    await writeRuntimePool(paths, { node: [{ id: 'node-20', label: 'node 20', path: 'C:/tools/node20' }] })
    // 池里同路径的条目已在全局设置里,且用户改过它的显示名
    const store = paths.store
    const seed = await store.ensureEntries({
      sdks: [{ sdkId: 'sdk-seeded', type: 'generic', name: '我命名的 SDK', binDir: 'C:/tools/node20', env: {}, isDefault: false, source: 'manual' }],
    })
    assert.equal(seed.ok, true)
    const settingsSeeded = await readJson(paths.settingsPath)
    settingsSeeded.sdks[0].sdkId = 'sdk-seeded'
    await writeFile(paths.settingsPath, `${JSON.stringify(settingsSeeded, null, 2)}\n`, 'utf8')

    const result = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })
    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    const settings = await readJson(paths.settingsPath)
    // 迁移新建了它自己算出的 SDK 条目,但用户那条一个字节不动
    const seeded = settings.sdks.find((sdk) => sdk.sdkId === 'sdk-seeded')
    assert.equal(seeded.name, '我命名的 SDK')
    assert.equal(seeded.binDir, 'C:/tools/node20')
    assert.equal(ledger.configs[0].targetId, settings.targets[0].targetId, '配置指到迁移补建的全局目标')
    // 迁移按旧运行库条目算出自己的 SDK 条目并让目标绑定它;用户那条同目录条目不动
    const built = settings.sdks.find((sdk) => sdk.sdkId !== 'sdk-seeded')
    assert.equal(settings.targets[0].sdkId, built.sdkId, '目标绑定迁移补建的 SDK')
  })
})

test('目标:目标类型不认识时迁移为不可用占位目标,不写进全局设置', async () => {
  await withWorkspace(async (paths) => {
    // 目标类型写在 environment.type 上;旧配置顶层的 type 是进程类型,不参与目标判定
    await writeLegacy(paths, legacyText([legacyEntry({ id: 'weird', environment: { type: 'podman-remote' } })]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    // 占位目标不写 targetId 键:没有目标,和「有目标」在落盘上必须分得开
    assert.equal('targetId' in ledger.configs[0], false)
    await assert.rejects(readFile(paths.settingsPath, 'utf8'), '一个全局条目都不建')
    assert.deepEqual(result.migration.globalIds, [])
    assert.equal(result.placeholders.length, 1)
    assert.equal(result.placeholders[0].reason, 'target-type-unknown')
    assert.equal(result.placeholders[0].originalType, 'podman-remote')
  })
})

test('目标:旧配置顶层的 type 是进程类型,不影响目标类型判定', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ id: 'proc', type: 'podman-remote' })]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(result.placeholders, [])
    const ledger = await readJson(paths.supplementPath)
    assert.notEqual(ledger.configs[0].targetId, null)
    const settings = await readJson(paths.settingsPath)
    assert.equal(settings.targets[0].type, 'local')
  })
})

test('目标:environment.kind 不认识时同样迁移为占位目标', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ environment: { kind: 'firecracker', image: 'x' } })]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.placeholders[0].reason, 'environment-kind')
    assert.equal(result.placeholders[0].originalType, 'firecracker')
    await assert.rejects(readFile(paths.settingsPath, 'utf8'))
  })
})

// ---------- SDK 与旧运行库 id ----------

test('SDK:旧 runtime 是池里的条目 id,按 id 取路径,ID 不能当路径', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ runtime: 'node-20' })]))
    await writeRuntimePool(paths, { node: [{ id: 'node-20', label: 'node 20', path: 'C:/tools/node20' }] })
    const result = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    const settings = await readJson(paths.settingsPath)
    // binDir 是池里的 path,不是 `node-20`
    assert.equal(settings.sdks[0].binDir, 'C:/tools/node20')
    assert.notEqual(settings.sdks[0].binDir, 'node-20')
    // local 目标绑定它,配置的 sdkId 与目标的 sdkId 一致
    assert.equal(settings.targets[0].type, 'local')
    assert.equal(settings.targets[0].sdkId, settings.sdks[0].sdkId)
    assert.equal(settings.targets[0].sdkId, settings.sdks[0].sdkId)
    assert.equal(ledger.configs[0].targetId, settings.targets[0].targetId)
  })
})

test('SDK:池里没有这个 id 时报告,不把 id 当路径写进设置', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ runtime: 'missing-id' })]))
    await writeRuntimePool(paths, { node: [{ id: 'node-20', path: 'C:/tools/node20' }] })
    const result = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })

    assert.equal(result.ok, true, JSON.stringify(result))
    const settings = await readJson(paths.settingsPath)
    assert.equal(settings.sdks.every((sdk) => sdk.binDir !== 'missing-id'), true, 'ID 不能当路径')
    assert.equal(result.dropped.some((item) => item.field === 'runtime'), true)
  })
})

test('SDK:同一个路径只生成一个条目,不同路径各一个', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText(legacyEntries([
      { runtime: 'node-20' },
      { runtime: 'node-20-alias' },
      { runtime: 'node-22' },
    ])))
    await writeRuntimePool(paths, {
      node: [
        { id: 'node-20', path: 'C:/tools/node20' },
        { id: 'node-20-alias', path: 'C:\\tools\\node20' },
        { id: 'node-22', path: 'C:/tools/node22' },
      ],
    })
    await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })

    const settings = await readJson(paths.settingsPath)
    // 规范化后同路径去重:两条 node-20 共用一个条目,node-22 一个
    assert.equal(settings.sdks.length, 2)
    assert.deepEqual(settings.sdks.map((sdk) => sdk.binDir).sort(), ['C:/tools/node20', 'C:/tools/node22'])
  })
})

test('SDK:local 配置没有 runtime 时生成 bin 为空的不可用条目并绑定它', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    const settings = await readJson(paths.settingsPath)
    assert.equal(settings.sdks.length, 1)
    assert.equal(settings.sdks[0].binDir, '')
    assert.equal(settings.targets[0].sdkId, settings.sdks[0].sdkId)
    assert.equal(ledger.configs[0].targetId, settings.targets[0].targetId)
  })
})

// ---------- 命令、cwd、env ----------

test('shellCommand:本身是命令行,原样作为 command,不再包一层 sh', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ run: { shellCommand: 'npm ci && node server.js' } })]))
    await paths.migrate()

    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.configs[0].task.command, 'npm ci && node server.js')
    // 没有参数就是空参数:按省略规则不写这个键,读回来等价于空数组
    assert.deepEqual(ledger.configs[0].task.args ?? [], [])
  })
})

test('结构化命令:command 与 args 原样,不拼成命令行', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ run: { command: 'node', args: ['server.js', '--port', '3000'] } })]))
    await paths.migrate()

    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.configs[0].task.command, 'node')
    assert.deepEqual(ledger.configs[0].task.args, ['server.js', '--port', '3000'])
  })
})

test('cwd:旧缺省 cwd 时省略 options.cwd,与账本同语义(工作区根)', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ cwd: '${workspace}' })]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.equal('cwd' in (ledger.configs[0].options ?? {}), false, '省略等于工作区根,不写成占位表达式')
    const tasks = await readTasksOf(paths)
    assert.equal('cwd' in (tasks[0].options ?? {}), false, '任务与账本同语义')
  })
})

test('cwd:旧配置写了真实 cwd 时原样写入任务与账本', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ cwd: '/srv/app' })]))
    await paths.migrate()

    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.configs[0].task.options.cwd, '/srv/app')
    const tasks = await readTasksOf(paths)
    assert.equal(tasks[0].options.cwd, '/srv/app', '用户声明的 cwd 必须原样保留')
  })
})

test('env:旧 config.env 保留为运行配置覆盖', async () => {
  await withWorkspace(paths => {
    return (async () => {
      await writeLegacy(paths, legacyText([legacyEntry({ env: { NODE_ENV: 'test', PORT: 3000 } })]))
      await paths.migrate()

      const ledger = await readJson(paths.supplementPath)
      assert.deepEqual(ledger.configs[0].task.options.env, { NODE_ENV: 'test', PORT: '3000' })
    })()
  })
})

// ---------- 降级 ----------

test('降级:缺 command 迁移为不可运行配置,不跳过', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ run: {} })]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.configs.length, 1)
    assert.equal(ledger.configs[0].task.command, '')
    assert.deepEqual(result.degraded.map((item) => item.code), ['command-missing'])
  })
})

test('降级:缺 label 用 id 当显示名;一条配置缺两项只算一条', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([{ id: 'only-id', run: {} }]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.configs[0].label, 'only-id')
    assert.equal(result.degraded.length, 2)
    assert.deepEqual(result.degraded.map((item) => item.configId), ['only-id', 'only-id'])
  })
})

test('降级:build 与 beforeRun 结构化迁移,无对应字段的部分显式报告', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({
      build: { command: 'npm', args: ['run', 'build'], outputs: ['dist'], continueOnError: true, timeoutMs: 60000 },
      beforeRun: [{ command: 'npm', args: ['ci'] }],
    })]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.configs[0].build.command, 'npm')
    assert.deepEqual(ledger.configs[0].build.args, ['run', 'build'])
    assert.equal(ledger.configs[0].build.timeoutMs, 60000)
    assert.equal(ledger.configs[0].build.outputs, undefined, '新结构没有产物字段')
    assert.deepEqual(ledger.configs[0].beforeRun, ['npm ci'])
    const droppedFields = result.dropped.map((item) => item.field)
    assert.equal(droppedFields.includes('build.outputs'), true)
    assert.equal(droppedFields.includes('build.continueOnError'), true)
  })
})

test('降级:instanceLimit 忽略并在旧文件里原样保留', async () => {
  await withWorkspace(async (paths) => {
    const text = await writeLegacy(paths, legacyText([legacyEntry({ instanceLimit: 2 })]))
    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    const ledger = await readJson(paths.supplementPath)
    assert.equal('instanceLimit' in ledger.configs[0], false)
    assert.equal(await readFile(paths.legacyPath, 'utf8'), text, '旧文件字节不动')
    assert.equal(JSON.parse(text.slice(text.indexOf('{'))).configurations[0].instanceLimit, 2)
  })
})

// ---------- 撞名 ----------

test('撞名:旧文件里两条配置 label 相同判 migration-collision', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([
      legacyEntry({ id: 'a', name: '同名' }),
      legacyEntry({ id: 'b', name: '同名' }),
    ]))
    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-collision')
    assert.equal(result.collisions[0].where, 'legacy')
    await expectNoWrite(paths)
  })
})

test('撞名:与 tasks.json 里已有任务重名(即使语义相同)判 migration-collision', async () => {
  await withWorkspace(async (paths) => {
    await writeSupplement(paths, { version: 1, retiredIds: [], configs: [{ configId: 'other', label: '别的配置', task: { taskLabel: '别的配置', command: 'node' }, order: 0 }] })
    await writeTasks(
      paths,
      `${JSON.stringify({ version: '2.0.0', tasks: [{ label: 'API 服务', type: 'process', command: 'node', args: ['server.js'] }] }, null, 2)}\n`,
    )
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const tasksBefore = await readFile(paths.tasksPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-collision')
    assert.equal(result.collisions[0].label, 'API 服务')
    assert.equal(await readFile(paths.tasksPath, 'utf8'), tasksBefore)
  })
})

test('撞名:已有任务 type 不是 process 也按撞名,不接管', async () => {
  await withWorkspace(async (paths) => {
    await writeSupplement(paths, { version: 1, retiredIds: [], configs: [{ configId: 'other', label: '别的配置', task: { taskLabel: '别的配置', command: 'node' }, order: 0 }] })
    await writeTasks(paths, `${JSON.stringify({ version: '2.0.0', tasks: [{ label: 'API 服务', type: 'shell', command: 'node server.js' }] }, null, 2)}\n`)
    await writeLegacy(paths, legacyText([legacyEntry()]))

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-collision')
  })
})

// ---------- 三步事务与崩溃阶段 ----------

test('崩溃在第一步之后:补充文件不存在时收敛,任务文件不被重写', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const crashed = await paths.migrate({ crashAt: CRASH_POINT.TASKS_WRITTEN })
    assert.equal(crashed.ok, false)
    assert.equal(crashed.reason, 'crashed')
    const afterCrash = await readFile(paths.tasksPath, 'utf8')
    await assert.rejects(readFile(paths.supplementPath, 'utf8'))

    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'supplement-only')
    assert.equal(await readFile(paths.tasksPath, 'utf8'), afterCrash, '残留任务一个字节不动')
    const ledger = await readJson(paths.supplementPath)
    assert.deepEqual(ledger.configs.map((config) => config.configId), ['api'])
    assert.deepEqual(ledger.migration.globalIds, [])
  })
})

test('崩溃在第二步之后:补建 globalIds 后清空,条目真实落盘且幂等', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ runtime: 'node-20' })]))
    await writeRuntimePool(paths, { node: [{ id: 'node-20', path: 'C:/tools/node20' }] })
    const crashed = await paths.migrate({ crashAt: CRASH_POINT.SUPPLEMENT_WRITTEN, runtimePoolPath: paths.runtimePoolPath })
    assert.equal(crashed.reason, 'crashed')
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.migration.globalIds.length, 2, 'globalIds 带着目标与 SDK 两个 ID')
    await assert.rejects(readFile(paths.settingsPath, 'utf8'), '第三步还没发生')

    const result = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'backfill-globals')
    // 目标与 SDK 真实落盘,引用匹配
    const settings = await readJson(paths.settingsPath)
    assert.equal(settings.targets.length, 1)
    assert.equal(settings.sdks.length, 1)
    assert.equal(settings.sdks[0].binDir, 'C:/tools/node20')
    assert.equal(settings.targets[0].sdkId, settings.sdks[0].sdkId)
    for (const id of ledger.migration.globalIds) {
      assert.equal(settings.targets.some((t) => t.targetId === id) || settings.sdks.some((s) => s.sdkId === id), true, `补建 ${id}`)
    }
    const after = await readJson(paths.supplementPath)
    assert.deepEqual(after.migration.globalIds, [])
    assert.equal(after.txn.seq, ledger.txn.seq, '清空不改 seq')

    // 再跑一次什么都不做
    const third = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })
    assert.equal(third.action, 'none')
  })
})

test('补建:部分条目已存在时只补缺的,已存在的复用', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ runtime: 'node-20' })]))
    await writeRuntimePool(paths, { node: [{ id: 'node-20', path: 'C:/tools/node20' }] })
    await paths.migrate({ crashAt: CRASH_POINT.SUPPLEMENT_WRITTEN, runtimePoolPath: paths.runtimePoolPath })
    const ledger = await readJson(paths.supplementPath)

    // 手工把 SDK 条目建好(模拟用户自己建过),目标仍然缺
    const sdkId = ledger.migration.globalIds.find((id) => id.startsWith('sdk-'))
    await writeFile(
      paths.settingsPath,
      `${JSON.stringify({ version: 2, targets: [], sdks: [{ sdkId, type: 'generic', name: '我建的', binDir: 'C:/tools/node20', env: {}, isDefault: false, source: 'manual' }] }, null, 2)}\n`,
      'utf8',
    )

    const result = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })

    assert.equal(result.ok, true, JSON.stringify(result))
    const settings = await readJson(paths.settingsPath)
    assert.equal(settings.sdks[0].name, '我建的', '已存在的 SDK 不被覆盖')
    assert.equal(settings.targets.length, 1, '缺的目标被补上')
    assert.deepEqual((await readJson(paths.supplementPath)).migration.globalIds, [])
  })
})

test('补建:旧文件原件缺失而仍有缺项时留 pending 并按迁移记录对不上报告', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ runtime: 'node-20' })]))
    await writeRuntimePool(paths, { node: [{ id: 'node-20', path: 'C:/tools/node20' }] })
    await paths.migrate({ crashAt: CRASH_POINT.SUPPLEMENT_WRITTEN, runtimePoolPath: paths.runtimePoolPath })
    const ledger = await readJson(paths.supplementPath)
    // 用户把旧文件原件删了:数据来源没了
    await rm(paths.legacyPath)

    const result = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    // 不造条目、不清队列
    const after = await readJson(paths.supplementPath)
    assert.deepEqual(after.migration.globalIds, ledger.migration.globalIds, 'globalIds 保持 pending')
    await assert.rejects(readFile(paths.settingsPath, 'utf8'), '不造条目')
  })
})

test('补建:旧文件原件被改过(指纹不符)时同样留 pending 报告', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ runtime: 'node-20' })]))
    await writeRuntimePool(paths, { node: [{ id: 'node-20', path: 'C:/tools/node20' }] })
    await paths.migrate({ crashAt: CRASH_POINT.SUPPLEMENT_WRITTEN, runtimePoolPath: paths.runtimePoolPath })
    const ledger = await readJson(paths.supplementPath)
    await writeFile(paths.legacyPath, legacyText([legacyEntry({ runtime: 'node-22' })]), 'utf8')

    const result = await paths.migrate({ runtimePoolPath: paths.runtimePoolPath })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    assert.deepEqual((await readJson(paths.supplementPath)).migration.globalIds, ledger.migration.globalIds)
  })
})

test('崩溃在第三步之后:globalIds 已清空,再跑只补建不重写', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const crashed = await paths.migrate({ crashAt: CRASH_POINT.GLOBAL_IDS_CLEARED })
    assert.equal(crashed.reason, 'crashed')
    const ledger = await readJson(paths.supplementPath)
    assert.deepEqual(ledger.migration.globalIds, [])

    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'none')
    assert.deepEqual((await readJson(paths.supplementPath)).migration.globalIds, [])
  })
})

test('写失败:第二步失败时任务文件回到原字节', async () => {
  await withWorkspace(async (paths) => {
    const original = '{"version":"2.0.0","tasks":[{"label":"用户任务","type":"shell","command":"echo hi"}]}\n'
    await writeTasks(paths, original)
    await writeLegacy(paths, legacyText([legacyEntry()]))
    let renamed = 0
    const io = {
      rename: async (from, to) => {
        if (String(to).endsWith('dsh-tasks.json')) {
          renamed += 1
          throw Object.assign(new Error('拒绝'), { code: 'EACCES' })
        }
        return rename(from, to)
      },
    }
    const result = await paths.migrate({ io })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'storage-path-invalid')
    assert.equal(renamed > 0, true)
    assert.equal(await readFile(paths.tasksPath, 'utf8'), original)
    await assert.rejects(readFile(paths.settingsPath, 'utf8'))
  })
})

test('写失败:第三步失败保留 globalIds 以便下次补建', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const store = {
      ensureEntries: async () => {
        throw Object.assign(new Error('拒绝'), { code: 'EACCES' })
      },
    }
    const result = await paths.migrate({ settingsStore: store })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'storage-path-invalid')
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.migration.globalIds.length > 0, true, 'globalIds 必须保留')
    await assert.rejects(readFile(paths.settingsPath, 'utf8'))
  })
})

// ---------- 单字段写回:只改跨度,其它字节原样(L274) ----------

test('单字段写回:补指纹只替换那个值,非默认缩进与键序原样', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    // 用户手改过的补充文件:4 空格缩进、键序打乱、带额外字段。账本非空才算「已迁移、只缺指纹」
    const odd = [`{`,
      `    "retiredIds": [],`,
      `    "version": 1,`,
      `    "configs": [`,
      `        {`,
      `            "configId": "kept",`,
      `            "label": "保留的配置",`,
      `            "task": { "taskLabel": "保留的配置", "command": "node" },`,
      `            "order": 0`,
      `        }`,
      `    ],`,
      `    "migration": {`,
      `        "completedAt": "2026-01-01T00:00:00.000Z",`,
      `        "globalIds": [],`,
      `        "sourceFingerprint": null`,
      `    },`,
      `    "txn": {`,
      `        "seq": 7,`,
      `        "state": "committed",`,
      `        "tasksDigest": null,`,
      `        "configsDigest": null`,
      `    }`,
      `}`, ``].join('\n')
    await mkdir(join(paths.workspace, '.vscode'), { recursive: true })
    await writeFile(paths.supplementPath, odd, 'utf8')
    // 任务文件里已有那条配置的任务,且旧配置那条也在:这样只补指纹
    await writeTasks(
      paths,
      `${JSON.stringify({ version: '2.0.0', tasks: [{ label: '保留的配置', type: 'process', command: 'node' }, { label: 'API 服务', type: 'process', command: 'node', args: ['server.js'] }] }, null, 2)}\n`,
    )
    const text = await readFile(paths.legacyPath, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'fingerprint-only')
    const after = await readFile(paths.supplementPath, 'utf8')
    // 除了那个指纹,一个字节都不变:缩进、键序、字段集合
    assert.equal(after, odd.replace('"sourceFingerprint": null', `"sourceFingerprint": ${JSON.stringify(sha256Of(text))}`))
    assert.equal(result.postWrites.includes('migration-fingerprint'), true)
  })
})

test('单字段写回:清空 globalIds 只替换那个值,seq 与其它字段原样', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const first = await paths.migrate()
    assert.equal(first.ok, true, JSON.stringify(first))
    const ledger = await readJson(paths.supplementPath)
    const targetId = ledger.configs[0].targetId
    // 造出 pending 状态:全局里没有那条目标,globalIds 待补;同时是 4 空格缩进
    await rm(paths.settingsPath)
    const pretty = `${JSON.stringify({ ...ledger, migration: { ...ledger.migration, globalIds: [targetId] } }, null, 4)}\n`
    await writeFile(paths.supplementPath, pretty, 'utf8')
    const seqBefore = ledger.txn.seq

    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'backfill-globals')
    const after = await readFile(paths.supplementPath, 'utf8')
    // 只替换数组值本身,其它字节(缩进、键序、seq)一个不动
    const expected = pretty.replace(/"globalIds": \[[\s\S]*?\]/u, '"globalIds": []')
    assert.notEqual(expected, pretty, '夹具里确实有待清空的 globalIds')
    assert.equal(after, expected)
    const parsed = JSON.parse(after)
    assert.equal(parsed.txn.seq, seqBefore, 'seq 不变')
    assert.deepEqual(parsed.configs, ledger.configs, 'configs 不动')
  })
})

// ---------- 设置损坏(L83) ----------

test('设置损坏:不需要迁移时照常返回,已迁移用户仍可用工作区配置', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const first = await paths.migrate()
    assert.equal(first.ok, true, JSON.stringify(first))
    const supplementBefore = await readFile(paths.supplementPath, 'utf8')
    // 全局设置坏掉
    await writeFile(paths.settingsPath, '{ broken', 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.action, 'none', '已迁移:不受设置损坏影响')
    assert.equal(await readFile(paths.supplementPath, 'utf8'), supplementBefore)
  })
})

test('设置损坏:需要迁移时按 settings-corrupted 报告,不写工作区文件', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    await mkdir(paths.dataDir, { recursive: true })
    await writeFile(paths.settingsPath, '{ broken', 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'settings-corrupted')
    await assert.rejects(readFile(paths.tasksPath, 'utf8'))
    await assert.rejects(readFile(paths.supplementPath, 'utf8'))
  })
})

// ---------- 留档 ----------

test('留档:原补充文件有字节且目标不存在时排它创建,只写一次', async () => {
  await withWorkspace(async (paths) => {
    const original = '{"version":1,"retiredIds":["old"],"configs":[]}\n'
    await mkdir(join(paths.workspace, '.vscode'), { recursive: true })
    await writeFile(paths.supplementPath, original, 'utf8')
    await writeTasks(paths, '{"version":"2.0.0","tasks":[]}\n')
    await writeLegacy(paths, legacyText([legacyEntry()]))

    const result = await paths.migrate()

    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(await readFile(paths.archivePath, 'utf8'), original)
    const archiveStat = await stat(paths.archivePath)
    // 再迁一次:留档不被覆盖
    await rm(paths.supplementPath)
    await rm(paths.tasksPath)
    await writeFile(paths.archivePath, 'sentinel', 'utf8')
    await paths.migrate()
    assert.equal(await readFile(paths.archivePath, 'utf8'), 'sentinel')
    assert.equal(archiveStat.isFile(), true)
  })
})

test('留档:补充文件缺失时不创建留档文件', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const result = await paths.migrate()
    assert.equal(result.ok, true, JSON.stringify(result))
    await assert.rejects(readFile(paths.archivePath, 'utf8'))
  })
})

// ---------- 写入确认与零写底线(变异测试反推出来的缺口) ----------

test('写入确认:设置存储漏确认某个 ID 时该 ID 继续 pending,不清队列', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry({ runtime: 'node-20' })]))
    await writeRuntimePool(paths, { node: [{ id: 'node-20', path: 'C:/tools/node20' }] })
    // 只确认 SDK、不确认目标:目标那个 ID 必须留在队列里
    const realStore = createSettingsStore({ dataDir: paths.dataDir })
    const partialStore = {
      ensureEntries: async ({ targets, sdks }) => {
        const result = await realStore.ensureEntries({ targets: [], sdks })
        void targets
        return result
      },
    }
    const result = await paths.migrate({ settingsStore: partialStore, runtimePoolPath: paths.runtimePoolPath })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'migration-failed')
    const ledger = await readJson(paths.supplementPath)
    // 目标没确认,ID 留在 globalIds;下一轮还会补
    assert.equal(ledger.migration.globalIds.length > 0, true)
    assert.deepEqual(ledger.migration.globalIds, result.globalIds)
    const settings = await readJson(paths.settingsPath)
    for (const id of ledger.migration.globalIds) {
      assert.equal(settings.targets.some((item) => item.targetId === id), false, '未确认的 ID 确实没落盘')
    }
  })
})

test('缺设置存储:需要建全局条目时判失败,清队列前不妥协', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    const result = await paths.migrate({ settingsStore: null })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'settings-store-missing')
    // 目标没建,队列必须留着
    const ledger = await readJson(paths.supplementPath)
    assert.equal(ledger.migration.globalIds.length > 0, true)
    await assert.rejects(readFile(paths.settingsPath, 'utf8'))
  })
})

test('零写:任务文件是合法 JSON 但 tasks 不是数组时,不覆盖也不判成功', async () => {
  await withWorkspace(async (paths) => {
    await writeLegacy(paths, legacyText([legacyEntry()]))
    await mkdir(join(paths.workspace, '.vscode'), { recursive: true })
    const original = `${JSON.stringify({ version: '2.0.0', tasks: { not: 'array' } }, null, 2)}\n`
    await writeFile(paths.tasksPath, original, 'utf8')

    const result = await paths.migrate()

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'shape-invalid')
    assert.equal(await readFile(paths.tasksPath, 'utf8'), original)
    await assert.rejects(readFile(paths.supplementPath, 'utf8'))
  })
})
