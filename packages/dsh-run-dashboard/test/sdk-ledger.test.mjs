// SDK 元数据(sdkProfileId / sdkValues)贯穿投影层与账本的定向测试(UI-02 · SDK 配置格式)。
//
// 守四条口径:
//   1. 元数据可选顶层键:磁盘(A 面)、平铺(B 面)、tasks.json 任务对象(C 面)三侧里,
//      只有 A/B 面携带,标准 tasks.json 不写任何 SDK 元数据
//   2. sdkProfileId 缺值时元数据整体不存在;带 profileId 时值表缺值按 {}
//   3. 坏数据(sdkValues 无 profileId、非法取值、非对象)读盘按 shape-invalid 拒,不静默丢
//   4. 旧数据(两个键都没写)读、写、复制往返字节级不变,指纹不变
//
// 只测分派范围内的三个文件:config-task.mjs(投影/指纹)、ledger.mjs(形状校验/落盘)、
// 新增本测试;复制链路经 config-editor 的公开入口 duplicateConfiguration 验证端到端保留。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { configsFingerprintOf, digestOfConfig, flatConfigOf, semanticKeyOfConfig, taskOfConfig } from '../src/lib/config-task.mjs'
import { emptyLedger, ledgerToDisk, readSupplement, validateLedgerShape, writeSupplement } from '../src/lib/ledger.mjs'
import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'

const withWorkspace = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sdk-ledger-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  try {
    return await fn({ workspace })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const supplementPathOf = (workspace) => join(workspace, '.vscode', 'dsh-tasks.json')
const tasksPathOf = (workspace) => join(workspace, '.vscode', 'tasks.json')

const readRawJson = async (path) => JSON.parse(await readFile(path, 'utf8'))

// A 面一条带完整 SDK 元数据的配置
const profiledConfig = (over = {}) => ({
  configId: 'svc',
  label: '服务',
  task: { taskLabel: '服务', command: 'node', args: ['server.js'] },
  order: 0,
  sdkProfileId: 'go-123',
  sdkValues: { target: 'main.go', flags: ['-v', '-x'], cached: true },
  ...over,
})

const withEditor = async (fn) => {
  return await withWorkspace(async ({ workspace }) => {
    await writeFile(
      tasksPathOf(workspace),
      `${JSON.stringify({
        version: '2.0.0',
        tasks: [{ label: '服务', type: 'process', command: 'node', args: ['server.js'], options: {} }],
      }, null, 2)}\n`,
      'utf8',
    )
    // profile 夹具带合法 run 命令与可选字段:保存端会按 sdk-profile 解析 run 阶段
    const settings = async () => ({
      ok: true,
      settings: {
        targets: [], sdks: [],
        sdkProfiles: [
          { id: 'go-123', schemaVersion: 1, name: 'Go', run: { executable: 'go', args: ['run', { field: 'target' }] }, fields: [{ id: 'target', name: '源文件', type: 'path' }] },
          { id: 'node-22', schemaVersion: 1, name: 'Node', run: { executable: 'node', args: [{ field: 'entry' }] }, fields: [{ id: 'entry', name: '入口', type: 'path' }] },
        ],
      },
    })
    const editor = createConfigEditor({ workspace, settings, store: createWorkspaceStore({ settings }), orphanIds: () => new Set() })
    return await fn({ editor, workspace })
  })
}

const shapeOf = (config) => validateLedgerShape({ version: 1, configs: [config] })

// ---------- 正常:三侧形状与指纹 ----------

test('正常:带 SDK 元数据的配置读盘后 A 面与 B 面都携带,值表类型保持 string/string[]/boolean', async () => {
  await withWorkspace(async ({ workspace }) => {
    const ledger = emptyLedger()
    ledger.configs = [profiledConfig()]
    await writeSupplement(workspace, ledger)
    const raw = await readRawJson(supplementPathOf(workspace))
    assert.equal(raw.configs[0].sdkProfileId, 'go-123')
    assert.deepEqual(raw.configs[0].sdkValues, { target: 'main.go', flags: ['-v', '-x'], cached: true })

    const read = await readSupplement(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    const disk = read.ledger.configs[0]
    assert.equal(disk.sdkProfileId, 'go-123')
    assert.deepEqual(disk.sdkValues, { target: 'main.go', flags: ['-v', '-x'], cached: true })
    const flat = flatConfigOf(profiledConfig())
    assert.equal(flat.sdkProfileId, 'go-123')
    assert.deepEqual(flat.sdkValues, { target: 'main.go', flags: ['-v', '-x'], cached: true })
  })
})

test('正常:落盘键序 sdkProfileId/sdkValues 排在声明字段之后,值表空对象与纯 profileId 同形', async () => {
  const disk = ledgerToDisk({
    ...emptyLedger(),
    configs: [
      profiledConfig(),
      profiledConfig({ configId: 'bare', label: '裸引用', sdkValues: {} }),
      profiledConfig({ configId: 'plain', label: '朴素', sdkProfileId: undefined, sdkValues: undefined }),
    ],
  })
  assert.deepEqual(Object.keys(disk.configs[0]), ['configId', 'label', 'task', 'order', 'sdkProfileId', 'sdkValues'])
  assert.deepEqual(Object.keys(disk.configs[1]), ['configId', 'label', 'task', 'order', 'sdkProfileId'], '空值表整键省略')
  assert.deepEqual(Object.keys(disk.configs[2]), ['configId', 'label', 'task', 'order'], '没有元数据时两个键都不出现')
})

test('正常:tasks.json 任务对象不写 SDK 元数据,type 固定 process', () => {
  const task = taskOfConfig(profiledConfig())
  assert.deepEqual(Object.keys(task), ['label', 'type', 'command', 'args', 'options'])
  assert.equal(task.type, 'process')
  assert.equal('sdkProfileId' in task, false)
  assert.equal('sdkValues' in task, false)
})

test('正常:digest 与语义身份不含 SDK 元数据,同一任务内容的副本算同值', () => {
  const withMeta = profiledConfig()
  const withoutMeta = profiledConfig({ sdkProfileId: undefined, sdkValues: undefined })
  assert.equal(digestOfConfig(withMeta), digestOfConfig(withoutMeta), 'digest 只由任务内容决定')
  assert.equal(semanticKeyOfConfig(withMeta), semanticKeyOfConfig(withoutMeta))
})

test('正常:账本指纹计入 sdkProfileId 与 sdkValues,值表键序不计数、数组保序、值类型区分', () => {
  const ledgerOf = (config) => ({ configs: [config], groups: [] })
  const base = profiledConfig()
  assert.notEqual(
    configsFingerprintOf(ledgerOf(base)),
    configsFingerprintOf(ledgerOf(profiledConfig({ sdkValues: { ...base.sdkValues, target: 'other.go' } }))),
    '改值要变',
  )
  assert.notEqual(
    configsFingerprintOf(ledgerOf(base)),
    configsFingerprintOf(ledgerOf(profiledConfig({ sdkProfileId: 'go-124' }))),
    '换实例要变',
  )
  const reordered = profiledConfig({ sdkValues: { cached: true, flags: ['-v', '-x'], target: 'main.go' } })
  assert.equal(configsFingerprintOf(ledgerOf(base)), configsFingerprintOf(ledgerOf(reordered)), '值表键序不计数')
  assert.notEqual(
    configsFingerprintOf(ledgerOf(base)),
    configsFingerprintOf(ledgerOf(profiledConfig({ sdkValues: { ...base.sdkValues, flags: ['-x', '-v'] } }))),
    '参数数组保序',
  )
  assert.notEqual(
    configsFingerprintOf(ledgerOf(base)),
    configsFingerprintOf(ledgerOf(profiledConfig({ sdkValues: { ...base.sdkValues, flags: '-v' } }))),
    '数组与字符串是不同的取值',
  )
})

// ---------- 正常:复制与保存链路保留元数据 ----------

test('正常:复制保留 sdkProfileId 与 sdkValues,写盘形态与原配置同构', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const ledger = emptyLedger()
    ledger.configs = [profiledConfig()]
    const seeded = await writeSupplement(workspace, ledger)
    assert.equal(seeded.ok, true, JSON.stringify(seeded))

    const copied = await editor.duplicateConfiguration({ configId: 'svc' })
    assert.equal(copied.ok, true, JSON.stringify(copied))
    assert.equal(copied.config.sdkProfileId, 'go-123', '编辑器视图带同一实例引用')
    assert.deepEqual(copied.config.sdkValues, { target: 'main.go', flags: ['-v', '-x'], cached: true })

    const raw = await readRawJson(supplementPathOf(workspace))
    const source = raw.configs.find((item) => item.configId === 'svc')
    const copy = raw.configs.find((item) => item.configId === copied.configId)
    assert.equal(copy.sdkProfileId, 'go-123')
    assert.deepEqual(copy.sdkValues, source.sdkValues, '值表整块原样带过来')
    assert.deepEqual([source.task.command, source.task.args], ['node', ['server.js']], '复制不改原生投影')
    const effective = { ...source, task: { ...source.task, command: 'go', args: ['run', 'main.go'] } }
    assert.equal(digestOfConfig(effective), digestOfConfig(copy), '新任务按当前模板生成')
    assert.equal(semanticKeyOfConfig(effective), semanticKeyOfConfig(copy), '与实际执行的语义身份一致')

    const tasks = await readRawJson(tasksPathOf(workspace))
    for (const task of tasks.tasks) {
      assert.equal('sdkProfileId' in task, false, 'tasks.json 不写 SDK 元数据')
      assert.equal('sdkValues' in task, false, 'tasks.json 不写 SDK 元数据')
    }
  })
})

test('正常:保存新建带 SDK 元数据的草稿,落盘收敛与读取一致', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const saved = await editor.saveConfiguration({
      configuration: { label: '另一条', command: 'node', args: [], options: { cwd: null, env: {} }, sdkProfileId: 'node-22', sdkValues: { entry: 'index.js', watch: true } },
      mode: 'create',
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const raw = await readRawJson(supplementPathOf(workspace))
    const config = raw.configs.find((item) => item.configId === saved.configId)
    assert.equal(config.sdkProfileId, 'node-22')
    assert.deepEqual(config.sdkValues, { entry: 'index.js', watch: true })
    const read = await readSupplement(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    const disk = read.ledger.configs.find((item) => item.configId === saved.configId)
    assert.deepEqual(disk.sdkValues, { entry: 'index.js', watch: true })

    // 缺值:只写 profileId 的草稿落盘后没有 sdkValues 键,读回值表按 {}
    const bare = await editor.saveConfiguration({
      configuration: { label: '第三条', command: 'node', args: [], options: { cwd: null, env: {} }, sdkProfileId: 'node-22' },
      mode: 'create',
    })
    assert.equal(bare.ok, true, JSON.stringify(bare))
    const rawAfter = await readRawJson(supplementPathOf(workspace))
    const bareOnDisk = rawAfter.configs.find((item) => item.configId === bare.configId)
    assert.equal('sdkValues' in bareOnDisk, false, '值表缺值时整个键省略')
    const readAfter = await readSupplement(workspace)
    const bareFlat = readAfter.ledger.configs.find((item) => item.configId === bare.configId)
    assert.deepEqual(bareFlat.sdkValues, {})
  })
})

// ---------- 坏数据:读盘按 shape-invalid 拒 ----------

test('坏数据:sdkValues 没有 sdkProfileId 按形状损坏报,不静默丢', () => {
  const shape = shapeOf(profiledConfig({ sdkProfileId: undefined }))
  assert.equal(shape.ok, false)
  assert.equal(shape.reason, 'shape-invalid')
  assert.match(String(shape.detail), /sdkValues/)
})

test('坏数据:sdkProfileId 不是非空字符串按形状损坏报', () => {
  for (const bad of [42, true, {}, '', '   ']) {
    const shape = shapeOf(profiledConfig({ sdkProfileId: bad, sdkValues: undefined }))
    assert.equal(shape.ok, false, `sdkProfileId=${JSON.stringify(bad)} 该被判损坏`)
    assert.equal(shape.reason, 'shape-invalid')
    assert.match(String(shape.detail), /sdkProfileId/)
  }
})

test('坏数据:sdkValues 不是对象,或取值超出 string/string[]/boolean,按形状损坏报并定位键', () => {
  const cases = [
    { sdkValues: [], detail: /sdkValues 不合法: 必须是对象/ },
    { sdkValues: 'main.go', detail: /sdkValues 不合法: 必须是对象/ },
    { sdkValues: 7, detail: /sdkValues 不合法: 必须是对象/ },
    { sdkValues: { target: 42 }, detail: /sdkValues\.target 不合法/ },
    { sdkValues: { flags: ['-v', 1] }, detail: /sdkValues\.flags 不合法/ },
    { sdkValues: { cached: null }, detail: /sdkValues\.cached 不合法/ },
    { sdkValues: { nested: { deep: 'x' } }, detail: /sdkValues\.nested 不合法/ },
  ]
  for (const { sdkValues, detail } of cases) {
    const shape = shapeOf(profiledConfig({ sdkValues }))
    assert.equal(shape.ok, false, `sdkValues=${JSON.stringify(sdkValues)} 该被判损坏`)
    assert.equal(shape.reason, 'shape-invalid')
    assert.match(String(shape.detail), detail)
  }
})

test('坏数据:两个键都写 null 与「没写」同义,不算损坏也不产生元数据', () => {
  const shape = shapeOf(profiledConfig({ sdkProfileId: null, sdkValues: null }))
  assert.equal(shape.ok, true, JSON.stringify(shape))
  const flat = flatConfigOf(shape.ledger.configs[0])
  assert.equal('sdkProfileId' in flat, false)
})

test('坏数据:损坏账本从磁盘读取同样报 shape-invalid,原文件不动', async () => {
  await withWorkspace(async ({ workspace }) => {
    // 写入路径会把非法值收敛掉,坏数据只能由外部(手写文件)进入磁盘
    await writeFile(
      supplementPathOf(workspace),
      `${JSON.stringify({
        version: 1,
        configs: [{ configId: 'svc', label: '服务', task: { taskLabel: '服务', command: 'node' }, order: 0, sdkProfileId: 'go-123', sdkValues: { target: 42 } }],
      }, null, 2)}\n`,
      'utf8',
    )
    const rawTextBefore = await readFile(supplementPathOf(workspace), 'utf8')
    const read = await readSupplement(workspace)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'shape-invalid')
    assert.match(String(read.detail), /sdkValues\.target/)
    assert.equal(await readFile(supplementPathOf(workspace), 'utf8'), rawTextBefore, '读取不写盘')
  })
})

// ---------- 旧数据:两键缺失的读写往返与复制 ----------

test('旧数据:没有 SDK 元数据的配置读、写往返字节级同形,平铺面不长出新键', async () => {
  await withWorkspace(async ({ workspace }) => {
    const legacyConfig = {
      configId: 'svc',
      label: '服务',
      task: { taskLabel: '服务', command: 'node', args: ['server.js'] },
      order: 0,
    }
    const ledger = emptyLedger()
    ledger.configs = [legacyConfig]
    await writeSupplement(workspace, ledger)
    const textBefore = await readFile(supplementPathOf(workspace), 'utf8')

    const read = await readSupplement(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    const flat = read.ledger.configs[0]
    assert.equal('sdkProfileId' in flat, false, '旧数据不凭空长出 sdkProfileId')
    assert.equal('sdkValues' in flat, false, '旧数据不凭空长出 sdkValues')

    const written = await writeSupplement(workspace, read.ledger)
    assert.equal(written.ok, true, JSON.stringify(written))
    assert.equal(await readFile(supplementPathOf(workspace), 'utf8'), textBefore, '往返字节级不变')

    // 指纹:同一份旧数据在本次改动前后语义一致(新语义字段在缺失时收敛为固定形态)
    const parsed = JSON.parse(textBefore)
    assert.equal(
      configsFingerprintOf({ configs: parsed.configs, groups: [] }),
      configsFingerprintOf({ configs: [flat], groups: [] }),
    )
  })
})

test('旧数据:未声明的顶层字段原样保留,复制旧配置不发明 SDK 元数据', async () => {
  await withEditor(async ({ editor, workspace }) => {
    const legacyRaw = {
      version: 1,
      configs: [{ configId: 'svc', label: '服务', task: { taskLabel: '服务', command: 'node', args: ['server.js'] }, order: 0, note: '用户备注' }],
    }
    await writeFile(supplementPathOf(workspace), `${JSON.stringify(legacyRaw, null, 2)}\n`, 'utf8')

    const copied = await editor.duplicateConfiguration({ configId: 'svc' })
    assert.equal(copied.ok, true, JSON.stringify(copied))
    const raw = await readRawJson(supplementPathOf(workspace))
    const source = raw.configs.find((item) => item.configId === 'svc')
    const copy = raw.configs.find((item) => item.configId === copied.configId)
    assert.equal(source.note, '用户备注', '未声明字段写回保留')
    assert.equal('sdkProfileId' in copy, false, '复制不发明元数据')
    assert.equal('sdkValues' in copy, false, '复制不发明值表')
  })
})

test('旧数据:标准 tasks.json 含未声明字段时,任务对象投影不携带 SDK 元数据', () => {
  const projected = taskOfConfig({ configId: 'a', label: 'A', task: { command: 'node' } })
  assert.deepEqual(Object.keys(projected), ['label', 'type', 'command', 'options'])
})
