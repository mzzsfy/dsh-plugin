// 配置顶层 hooks(UI-03)的数据层贯通:读、写、复制、指纹、校验。
//
// 守四条口径:
//   1. 显式 hooks:[] 与「没写 hooks」是两种口径:读出 []、写盘带键、指纹不同;
//      planHooks 判据就是 Array.isArray(config.hooks),空数组走 hooks 空计划
//   2. 旧数据(无 hooks 键)读、写往返磁盘形状字节不变,不迁移、不补键
//   3. 非法 hooks 读盘按 shape-invalid 拒,保存按 config/invalid 拒
//   4. 复制带独立数组;saveConfiguration 持久化 hooks;digestOfConfig 不含 hooks
//      (它描述 tasks.json 任务内容,任务文件不带 hooks)
//
// 只测分派范围内的三个文件:config-task.mjs(投影/指纹)、ledger.mjs(形状校验/归一/落盘)、
// config-editor.mjs(视图/字段校验/保存/复制);planHooks 行为分支只锚模型层既有契约。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { configsFingerprintOf, digestOfConfig, flatConfigOf } from '../src/lib/config-task.mjs'
import { emptyLedger, ledgerToDisk, normalizeConfig, readSupplement, validateLedgerShape, writeSupplement } from '../src/lib/ledger.mjs'
import { createConfigEditor, viewOf } from '../src/lib/config-editor.mjs'
import { planHooks } from '../src/model/run-hooks.js'

const withWorkspace = async (fn, { seedLedger = null } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hooks-data-'))
  const workspace = join(dir, 'ws')
  const suppPath = join(workspace, '.vscode', 'dsh-tasks.json')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  if (seedLedger !== null) await writeFile(suppPath, `${JSON.stringify(seedLedger, null, 2)}\n`, 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
  })
  try {
    return await fn({ workspace, suppPath, editor })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

const diskTextOf = async (suppPath) => readFile(suppPath, 'utf8')

// ---------- 读:显式 [] 与缺省是两种口径 ----------

test('读取:磁盘显式 hooks:[] 读出 [] 不吃掉;无 hooks 键的配置不长键', async () => {
  const seed = {
    ...emptyLedger(),
    configs: [
      { configId: 'empty', label: '空', task: { command: 'node' }, hooks: [] },
      { configId: 'legacy', label: '旧', task: { command: 'node' } },
    ],
  }
  await withWorkspace(async ({ workspace }) => {
    const read = await readSupplement(workspace)
    assert.equal(read.ok, true, JSON.stringify(read))
    const [empty, legacy] = read.ledger.configs
    assert.deepEqual(empty.hooks, [])
    assert.equal(Object.hasOwn(legacy, 'hooks'), false)
    // 平铺侧同一口径
    assert.deepEqual(flatConfigOf(empty).hooks, [])
    assert.equal(Object.hasOwn(flatConfigOf(legacy), 'hooks'), false)
  }, { seedLedger: seed })
})

test('读取:非法 hooks 读盘按 shape-invalid 拒,不静默丢字段', async () => {
  const seed = {
    ...emptyLedger(),
    configs: [{ configId: 'bad', label: '坏', task: { command: 'node' }, hooks: [{ kind: 'nope' }] }],
  }
  await withWorkspace(async ({ workspace }) => {
    const read = await readSupplement(workspace)
    assert.equal(read.ok, false)
    assert.equal(read.reason, 'shape-invalid')
    assert.match(read.detail, /hooks\[0\]\.kind/)
  }, { seedLedger: seed })
})

// ---------- 写:字节形状 ----------

test('写入:显式 [] 落盘带 hooks 键;旧配置写回磁盘无 hooks 键', async () => {
  const disk = ledgerToDisk({
    ...emptyLedger(),
    configs: [
      { configId: 'a', label: '甲', task: { command: 'node' }, hooks: [] },
      { configId: 'b', label: '乙', task: { command: 'node' }, hooks: [{ kind: 'script', command: 'x' }] },
    ],
  })
  assert.deepEqual(Object.keys(disk.configs[0]), ['configId', 'label', 'task', 'hooks'])
  assert.deepEqual(disk.configs[0].hooks, [])
  assert.deepEqual(disk.configs[1].hooks, [{ kind: 'script', command: 'x' }])
  // 落盘顺序固定:beforeRun 之后、sdkProfileId 之前
  const withSdk = ledgerToDisk({
    configs: [{ configId: 'c', label: '丙', task: { command: 'n' }, beforeRun: ['echo'], hooks: [], sdkProfileId: 'p', sdkValues: {} }],
  })
  assert.deepEqual(Object.keys(withSdk.configs[0]), ['configId', 'label', 'task', 'beforeRun', 'hooks', 'sdkProfileId'])
})

test('写入:无 hooks 键的旧配置写回字节不变', async () => {
  const seed = {
    version: 1,
    txn: { seq: 4, state: 'committed', tasksDigest: null, configsDigest: 'x'.repeat(64) },
    retiredIds: [],
    configs: [{ configId: 'old', label: '旧', task: { taskLabel: '旧', command: 'node', args: ['a.js'] }, order: 1000 }],
  }
  await withWorkspace(async ({ workspace, suppPath }) => {
    const before = await diskTextOf(suppPath)
    const read = await readSupplement(workspace)
    assert.equal(read.ok, true)
    const written = await writeSupplement(workspace, { ...read.ledger, txn: read.ledger.txn })
    assert.equal(written.ok, true, JSON.stringify(written))
    const after = await diskTextOf(suppPath)
    // 字节级不变:不迁移、不补键、键序不动
    assert.equal(after, before)
    assert.equal(after.includes('"hooks"'), false)
  }, { seedLedger: seed })
})

test('归一与往返:normalizeConfig 透传 hooks,configOfFlat 写回带独立数组', () => {
  const flat = normalizeConfig({ configId: 'n', label: 'n', command: 'n', hooks: [{ kind: 'script', command: 'x' }] })
  assert.deepEqual(flat.hooks, [{ kind: 'script', command: 'x' }])
  assert.equal(Object.hasOwn(normalizeConfig({ configId: 'n', label: 'n', command: 'n' }), 'hooks'), false)
  const round = ledgerToDisk({ configs: [{ ...flat, hooks: [] }] })
  assert.deepEqual(round.configs[0].hooks, [])
  // 深拷贝:改副本不动源
  const item = { kind: 'script', command: 'x' }
  const out = ledgerToDisk({ configs: [{ configId: 'd', label: 'd', task: { command: 'n' }, hooks: [item] }] })
  out.configs[0].hooks[0].command = 'changed'
  assert.equal(item.command, 'x')
})

// ---------- 指纹:显式 [] ≠ 缺省,内容与顺序计入 ----------

test('指纹:configsFingerprintOf 区分显式 [] 与缺省,计入内容与顺序', () => {
  const base = { configs: [{ configId: 'c', label: 'C', task: { command: 'n' } }], groups: [] }
  const explicit = { configs: [{ ...base.configs[0], hooks: [] }], groups: [] }
  assert.notEqual(configsFingerprintOf(base), configsFingerprintOf(explicit))
  const one = { configs: [{ ...base.configs[0], hooks: [{ kind: 'script', command: 'a' }] }], groups: [] }
  const other = { configs: [{ ...base.configs[0], hooks: [{ kind: 'script', command: 'b' }] }], groups: [] }
  assert.notEqual(configsFingerprintOf(one), configsFingerprintOf(other))
  // 顺序计入
  const reordered = { configs: [{ ...base.configs[0], hooks: [{ kind: 'script', command: 'b' }, { kind: 'script', command: 'a' }] }], groups: [] }
  const ordered = { configs: [{ ...base.configs[0], hooks: [{ kind: 'script', command: 'a' }, { kind: 'script', command: 'b' }] }], groups: [] }
  assert.notEqual(configsFingerprintOf(ordered), configsFingerprintOf(reordered))
  // 每条配置自己的 hooks 归自己:另一条从无到有改变指纹
  const secondAdds = { configs: [...one.configs, { ...base.configs[0] }], groups: [] }
  const secondExplicit = { configs: [...one.configs, { ...base.configs[0], hooks: [] }], groups: [] }
  assert.notEqual(configsFingerprintOf(secondAdds), configsFingerprintOf(secondExplicit))
})

test('digestOfConfig 不含 hooks:它描述 tasks.json 任务内容', () => {
  const plain = { configId: 'c', label: 'C', task: { taskLabel: 'C', command: 'n' } }
  const hooked = { ...plain, hooks: [{ kind: 'script', command: 'echo hi' }] }
  assert.equal(digestOfConfig(plain), digestOfConfig(hooked))
})

// ---------- 模型分支:hooks 路径与旧字段路径的判据 ----------

test('planHooks:显式 [] 走 hooks 空计划,缺省走旧字段转换', () => {
  const config = { configId: 'c', label: 'C', command: 'node', build: { command: 'npm run build' }, beforeRun: ['echo 1'] }
  const emptyHooks = planHooks({ ...config, hooks: [] }, [], {})
  assert.equal(emptyHooks.ok, true)
  assert.deepEqual(emptyHooks.steps, [])
  const legacy = planHooks(config, [], {})
  assert.equal(legacy.ok, true)
  assert.deepEqual(legacy.steps.map((step) => step.kind), ['build', 'script'])
})

// ---------- 编辑器:视图、校验、保存、复制 ----------

test('视图与字段校验:viewOf 带 hooks 原样;坏 hooks 按 FIELD_ORDER 报第一个错', async () => {
  // 视图:hooks 原样透传(含空串脚本项),缺省不长键
  const hooked = viewOf({ configId: 'v', label: 'v', task: { command: 'n' }, hooks: [{ kind: 'script', command: '' }] })
  assert.deepEqual(hooked.hooks, [{ kind: 'script', command: '' }])
  const plain = viewOf({ configId: 'v', label: 'v', task: { command: 'n' } })
  assert.equal(Object.hasOwn(plain, 'hooks'), false)
  await withWorkspace(async ({ editor }) => {
    const bad = await editor.saveConfiguration({
      configuration: { label: 'x', command: 'node', hooks: [{ kind: 'nope' }] },
      mode: 'create',
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'config/invalid')
    assert.equal(bad.parameter, 'hooks')
    assert.equal(bad.reason, 'unknown-kind')
    // 多字段同错只报第一个(beforeRun 在 hooks 之前)
    const first = await editor.saveConfiguration({
      configuration: { label: 'x', command: 'node', beforeRun: [42], hooks: [{ kind: 'nope' }] },
      mode: 'create',
    })
    assert.equal(first.ok, false)
    assert.equal(first.parameter, 'beforeRun')
    // 定位字段带出来:parameter 是 FIELD_ORDER 口径,field 指到 hooks[i] 的子键
    const located = await editor.saveConfiguration({
      configuration: { label: 'x', command: 'node', hooks: [{ kind: 'reference' }] },
      mode: 'create',
    })
    assert.equal(located.ok, false)
    assert.equal(located.parameter, 'hooks')
    assert.equal(located.field, 'hooks[0].configId')
    assert.equal(located.reason, 'shape')
  })
})

test('保存:create 带 hooks 持久化,update 清空用显式 [],null 不长键', async () => {
  await withWorkspace(async ({ workspace, suppPath, editor }) => {
    const created = await editor.saveConfiguration({
      configuration: { label: '服务', command: 'node', hooks: [{ kind: 'script', command: 'echo hi' }] },
      mode: 'create',
    })
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.deepEqual(created.config.hooks, [{ kind: 'script', command: 'echo hi' }])
    const raw = JSON.parse(await diskTextOf(suppPath))
    assert.deepEqual(raw.configs[0].hooks, [{ kind: 'script', command: 'echo hi' }])

    // 更新成显式 []:清空语义落盘
    const cleared = await editor.saveConfiguration({
      configuration: { configId: created.configId, label: '服务', command: 'node', hooks: [] },
      mode: 'update',
    })
    assert.equal(cleared.ok, true, JSON.stringify(cleared))
    assert.deepEqual(cleared.config.hooks, [])
    assert.deepEqual(JSON.parse(await diskTextOf(suppPath)).configs[0].hooks, [])

    // 更新不带 hooks 键:磁盘上的 [] 沿用,不是清空
    const untouched = await editor.saveConfiguration({
      configuration: { configId: created.configId, label: '服务', command: 'node' },
      mode: 'update',
    })
    assert.equal(untouched.ok, true, JSON.stringify(untouched))
    assert.deepEqual(untouched.config.hooks, [])
    assert.deepEqual(JSON.parse(await diskTextOf(suppPath)).configs[0].hooks, [])
  })
})

test('复制:副本带独立 hooks 数组,盘面两侧各自保留', async () => {
  const hooks = [{ kind: 'script', command: 'echo hi' }]
  const seed = {
    ...emptyLedger(),
    txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    configs: [{ configId: 'src', label: '源', task: { command: 'node' }, order: 1000, hooks }],
  }
  await withWorkspace(async ({ workspace, suppPath, editor }) => {
    // 任务文件先在:复制要按名字写任务块
    await writeFile(join(workspace, '.vscode', 'tasks.json'), `${JSON.stringify({ version: '2.0.0', tasks: [{ label: '源', type: 'process', command: 'node' }] }, null, 2)}\n`, 'utf8')
    const opened = await editor.openEditor({ workspace })
    assert.equal(opened.ok, true, JSON.stringify(opened))
    const copied = await editor.duplicateConfiguration({ workspace, configId: 'src' })
    assert.equal(copied.ok, true, JSON.stringify(copied))
    const raw = JSON.parse(await diskTextOf(suppPath))
    const source = raw.configs.find((item) => item.configId === 'src')
    const copy = raw.configs.find((item) => item.configId !== 'src')
    assert.deepEqual(source.hooks, hooks)
    assert.deepEqual(copy.hooks, hooks)
    // 独立数组:改副本不动源(以编辑器读回的内存视图为准)
    const reopened = await editor.openEditor({ workspace })
    const copyView = reopened.configs.find((item) => item.configId !== 'src')
    const sourceView = reopened.configs.find((item) => item.configId === 'src')
    assert.deepEqual(copyView.hooks, hooks)
    assert.deepEqual(sourceView.hooks, hooks)
    const after = await editor.saveConfiguration({
      configuration: { ...copyView, hooks: [{ kind: 'script', command: 'echo changed' }] },
      mode: 'update',
    })
    assert.equal(after.ok, true, JSON.stringify(after))
    const final = JSON.parse(await diskTextOf(suppPath))
    assert.deepEqual(final.configs.find((item) => item.configId === 'src').hooks, hooks, '源配置的 hooks 不被副本波及')
  }, { seedLedger: seed })
})

test('validateLedgerShape:hooks 各类坏形状就地定位', () => {
  const configOf = (hooks) => ({ version: 1, configs: [{ configId: 'c', label: 'c', task: { command: 'n' }, ...(hooks === undefined ? {} : { hooks }) }] })
  const cases = [
    [configOf('nope'), /hooks 不合法/],
    [configOf([42]), /hooks\[0\] 不合法/],
    [configOf([{ kind: 'nope' }]), /hooks\[0\]\.kind 不合法/],
    [configOf([{ kind: 'build' }, { kind: 'build' }]), /hooks\[1\] 不合法: duplicate-build/],
    [configOf([{ kind: 'reference' }]), /hooks\[0\]\.configId 不合法/],
    [configOf([{ kind: 'script' }]), /hooks\[0\]\.command 不合法/],
  ]
  for (const [raw, matcher] of cases) {
    const checked = validateLedgerShape(raw)
    assert.equal(checked.ok, false, JSON.stringify(raw))
    assert.equal(checked.reason, 'shape-invalid')
    assert.match(checked.detail, matcher)
  }
  // hooks: null 与「没写」同义:读盘放行,不长键
  const nulled = validateLedgerShape(configOf(null))
  assert.equal(nulled.ok, true, JSON.stringify(nulled))
  assert.equal(Object.hasOwn(nulled.ledger.configs[0], 'hooks'), false)
})
