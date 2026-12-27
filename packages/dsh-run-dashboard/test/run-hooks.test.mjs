// 启动前任务纯模型测试:hooks 校验与执行计划展开,全部纯函数,不执行命令。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { validateHooks, planHooks } from '../src/model/run-hooks.js'

// 契约文档里的示例 Go 定义,与 sdk-profile.test.mjs 夹具同构
const goProfile = {
  schemaVersion: 1,
  id: 'go',
  name: 'Go',
  version: { executable: 'go', args: ['version'] },
  build: { executable: 'go', args: ['build', { spread: 'buildArgs' }, '-o', { field: 'output' }, { field: 'source' }] },
  run: { executable: { field: 'output' }, args: [{ spread: 'programArgs' }] },
  fields: [
    { id: 'source', name: '源文件', type: 'path', requiredFor: ['build'] },
    { id: 'output', name: '可执行文件', type: 'path', requiredFor: ['build', 'run'] },
    { id: 'buildArgs', name: '编译参数', type: 'args', optional: true },
    { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
  ],
}
const goValues = { source: 'main.go', output: 'app.out', buildArgs: ['-v'], programArgs: ['serve'] }
const goSettings = { sdkProfiles: [goProfile] }

// ---------- validateHooks ----------

test('校验:非数组与元素非对象定位到 hooks', () => {
  assert.deepEqual(validateHooks('x'), { ok: false, field: 'hooks', reason: 'shape' })
  assert.deepEqual(validateHooks([null]), { ok: false, field: 'hooks[0]', reason: 'shape' })
  assert.deepEqual(validateHooks([42]), { ok: false, field: 'hooks[0]', reason: 'shape' })
})

test('校验:未知类型定位到 hooks[i].kind', () => {
  assert.deepEqual(validateHooks([{ kind: 'weird' }]), { ok: false, field: 'hooks[0].kind', reason: 'unknown-kind' })
  assert.deepEqual(validateHooks([{}]), { ok: false, field: 'hooks[0].kind', reason: 'unknown-kind' })
})

test('校验:构建最多一次,第二次出现就地定位', () => {
  assert.deepEqual(validateHooks([{ kind: 'build' }, { kind: 'build' }]), { ok: false, field: 'hooks[1]', reason: 'duplicate-build' })
})

test('校验:引用必须带非空 configId', () => {
  assert.deepEqual(validateHooks([{ kind: 'reference' }]), { ok: false, field: 'hooks[0].configId', reason: 'shape' })
  assert.deepEqual(validateHooks([{ kind: 'reference', configId: '' }]), { ok: false, field: 'hooks[0].configId', reason: 'empty' })
})

test('校验:脚本命令必须是字符串,空字符串合法', () => {
  assert.deepEqual(validateHooks([{ kind: 'script' }]), { ok: false, field: 'hooks[0].command', reason: 'shape' })
  assert.deepEqual(validateHooks([{ kind: 'script', command: 1 }]), { ok: false, field: 'hooks[0].command', reason: 'shape' })
  assert.deepEqual(validateHooks([{ kind: 'script', command: '' }]), { ok: true })
})

test('校验:各类任务只允许其声明的字段', () => {
  assert.deepEqual(validateHooks([
    { kind: 'build' },
    { kind: 'reference', configId: 'other' },
    { kind: 'script', command: 'echo hi' },
  ]), { ok: true })
  for (const item of [{ kind: 'build' }, { kind: 'reference', configId: 'other' }, { kind: 'script', command: 'x' }, { kind: 'script', file: 'x', interpreter: 'node' }]) {
    assert.deepEqual(validateHooks([{ ...item, note: 'x' }]), { ok: false, field: 'hooks[0].note', reason: 'unknown-field' })
  }
})

test('校验:显式构建的命令、参数、目录和超时逐字段定位', () => {
  for (const [key, values] of Object.entries({
    command: ['', ' ', null, 'bad\0name', 3], args: ['x', [1], ['bad\0arg'], null],
    cwd: [false, 'a\0b', null], timeoutMs: [0, -1, 1.5, null, '3', Number.MAX_SAFE_INTEGER + 1],
  })) for (const value of values) {
    const result = validateHooks([{ kind: 'script', command: '' }, { kind: 'build', command: 'npm', [key]: value }])
    assert.equal(result.ok, false, `${key}: ${value}`)
    assert.equal(result.field, `hooks[1].${key}`)
  }
})

test('计划:显式构建的 cwd/timeoutMs 透传,args 是副本', () => {
  const config = { configId: 'app', command: 'node server', options: { cwd: 'root' }, hooks: [{ kind: 'build', command: 'npm', args: ['run', 'build'], cwd: 'sub', timeoutMs: 120000 }] }
  const planned = planHooks(config, [config], {})
  assert.deepEqual(planned, { ok: true, steps: [{ kind: 'build', explicitBuild: true, config, command: 'npm', args: ['run', 'build'], cwd: 'sub', timeoutMs: 120000 }] })
  assert.notEqual(planned.steps[0].args, config.hooks[0].args)
})

test('计划:脚本步骤依序展开,空字符串保留', () => {
  const config = { configId: 'app', options: { cwd: 'root' }, hooks: ['echo a', '', 'echo b'].map(command => ({ kind: 'script', command })) }
  assert.deepEqual(planHooks(config, [config], {}), {
    ok: true,
    steps: [
      { kind: 'script', config, command: 'echo a', args: [], cwd: 'root', timeoutMs: undefined },
      { kind: 'script', config, command: '', args: [], cwd: 'root', timeoutMs: undefined },
      { kind: 'script', config, command: 'echo b', args: [], cwd: 'root', timeoutMs: undefined },
    ],
  })
})

test('计划:显式构建保持步骤位置,省略目录继承当前配置', () => {
  const config = { configId: 'app', options: { cwd: 'root' }, hooks: [{ kind: 'script', command: 'echo one' }, { kind: 'build', command: 'make' }, { kind: 'script', command: 'echo two' }] }
  const planned = planHooks(config, [config], {})
  assert.deepEqual(planned.steps.map((step) => [step.kind, step.command]), [['script', 'echo one'], ['build', 'make'], ['script', 'echo two']])
  assert.equal(planned.steps[1].cwd, 'root')
})

test('计划:无任何准备字段时给空步骤', () => {
  const config = { configId: 'app', command: 'node server' }
  assert.deepEqual(planHooks(config, [config], {}), { ok: true, steps: [] })
})

test('计划:无论有无 hooks 均拒绝顶层 build 和 beforeRun,引用同样拒绝', () => {
  const root = { configId: 'root', hooks: [{ kind: 'reference', configId: 'app' }] }
  for (const invalid of [{ build: { command: 'x' } }, { beforeRun: ['x'] }, { build: null }, { beforeRun: [] }]) {
    for (const extra of [{}, { hooks: [] }]) {
      const config = { configId: 'app', command: 'run', ...invalid, ...extra }
      const failure = { ok: false, field: Object.keys(invalid)[0], reason: 'unknown-field' }
      assert.deepEqual(planHooks(config, [config], {}), { ...failure, detail: 'app' })
      assert.deepEqual(planHooks(root, [root, config], {}), { ...failure, detail: 'root → app' })
    }
  }
})

test('计划:非数组不能视为空步骤', () => {
  for (const hooks of [null, {}, 'x']) {
    const config = { configId: 'app', hooks }
    assert.deepEqual(planHooks(config, [config], {}), { ok: false, field: 'hooks', reason: 'shape', detail: 'app' })
  }
})

// ---------- planHooks · 构建步骤 ----------

test('计划:显式构建不解析 SDK 编译参数', () => {
  const config = { configId: 'app', sdkProfileId: 'go', hooks: [{ kind: 'build', command: 'custom', args: ['x'] }] }
  const planned = planHooks(config, [config], goSettings)
  assert.deepEqual(planned, { ok: true, steps: [{ kind: 'build', explicitBuild: true, config, command: 'custom', args: ['x'], cwd: undefined, timeoutMs: undefined }] })
})

test('计划:模板构建按 SDK profile 解析编译命令', () => {
  const config = { configId: 'app', sdkProfileId: 'go', sdkValues: goValues, options: { cwd: 'root' }, hooks: [{ kind: 'build' }] }
  assert.deepEqual(planHooks(config, [config], goSettings), {
    ok: true,
    steps: [{ kind: 'build', config, command: 'go', args: ['build', '-v', '-o', 'app.out', 'main.go'], cwd: 'root', timeoutMs: undefined }],
  })
})

test('计划:无构建设置也无 SDK 时构建不可用', () => {
  const config = { configId: 'app', hooks: [{ kind: 'build' }] }
  assert.deepEqual(planHooks(config, [config], {}), { ok: false, field: 'hooks[0]', reason: 'build-unavailable', detail: 'app' })
})

test('计划:profile 不存在定位 sdkProfileId,profile 无编译命令时构建不可用', () => {
  const ghost = { configId: 'app', sdkProfileId: 'ghost', hooks: [{ kind: 'build' }] }
  assert.deepEqual(planHooks(ghost, [ghost], goSettings), { ok: false, field: 'sdkProfileId', reason: 'sdk-profile-not-found', detail: 'app' })
  const nodeProfile = { schemaVersion: 1, id: 'node', name: 'Node', run: { executable: 'node', args: [{ spread: 'programArgs' }] }, fields: [{ id: 'programArgs', name: '程序参数', type: 'args', optional: true }] }
  const config = { configId: 'app', sdkProfileId: 'node', hooks: [{ kind: 'build' }] }
  assert.deepEqual(planHooks(config, [config], { sdkProfiles: [nodeProfile] }), { ok: false, field: 'hooks[0]', reason: 'build-unavailable', detail: 'app' })
})

test('计划:模板构建拒绝单独附带参数、目录或超时', () => {
  for (const fields of [{ args: ['x'] }, { cwd: '.' }, { timeoutMs: 3 }]) {
    const config = { configId: 'app', sdkProfileId: 'go', sdkValues: goValues, hooks: [{ kind: 'build', ...fields }] }
    assert.deepEqual(planHooks(config, [config], goSettings), { ok: false, field: 'hooks[0].command', reason: 'empty', detail: 'app' })
  }
})

// ---------- planHooks · 引用展开 ----------

test('计划:引用项先展开被引用配置自身的准备,再接它的主命令', () => {
  const target = { configId: 'gen', command: 'npm', args: ['start'], options: { cwd: 'gen-cwd' }, hooks: [{ kind: 'script', command: 'echo prepare' }] }
  const root = { configId: 'app', command: 'node server', hooks: [{ kind: 'reference', configId: 'gen' }] }
  const planned = planHooks(root, [root, target], {})
  assert.deepEqual(planned, {
    ok: true,
    steps: [
      { kind: 'script', config: target, command: 'echo prepare', args: [], cwd: 'gen-cwd', timeoutMs: undefined },
      { kind: 'reference', config: target, command: 'npm', args: ['start'], cwd: 'gen-cwd', timeoutMs: undefined },
    ],
  })
  assert.strictEqual(planned.steps[0].config, target)
  assert.strictEqual(planned.steps[1].config, target)
})

test('计划:引用配置的主命令经 resolveProfileRun 按 profile 解析', () => {
  const target = { configId: 'gen', sdkProfileId: 'go', sdkValues: goValues, options: { cwd: 'gen-cwd' } }
  const root = { configId: 'app', command: 'node server', hooks: [{ kind: 'reference', configId: 'gen' }] }
  assert.deepEqual(planHooks(root, [root, target], goSettings), {
    ok: true,
    steps: [{ kind: 'reference', config: target, command: 'app.out', args: ['serve'], cwd: 'gen-cwd', timeoutMs: undefined }],
  })
})

test('计划:引用不存在时给出缺失原因与链', () => {
  const root = { configId: 'app', command: 'x', hooks: [{ kind: 'reference', configId: 'ghost' }] }
  assert.deepEqual(planHooks(root, [root], {}), { ok: false, field: 'hooks[0].configId', reason: 'reference-missing', detail: 'app → ghost' })
})

test('计划:自引用与间接循环给出完整链', () => {
  const self = { configId: 's', command: 's', hooks: [{ kind: 'reference', configId: 's' }] }
  assert.deepEqual(planHooks(self, [self], {}), { ok: false, field: 'hooks[0].configId', reason: 'reference-cycle', detail: 's → s' })
  const a = { configId: 'a', command: 'a', hooks: [{ kind: 'reference', configId: 'b' }] }
  const b = { configId: 'b', command: 'b', hooks: [{ kind: 'reference', configId: 'a' }] }
  assert.deepEqual(planHooks(a, [a, b], {}), { ok: false, field: 'hooks[0].configId', reason: 'reference-cycle', detail: 'a → b → a' })
})

test('计划:菱形引用的指数膨胀被上限拦下,线性链不误伤', () => {
  const layers = 10
  const idOf = (layer, slot) => `n${layer}-${slot}`
  const configs = []
  for (let layer = 0; layer < layers; layer += 1) {
    for (let slot = 0; slot < (layer === 0 ? 1 : 2); slot += 1) {
      configs.push({
        configId: idOf(layer, slot),
        command: 'run',
        hooks: layer === layers - 1 ? [] : [0, 1].map((nextSlot) => ({ kind: 'reference', configId: idOf(layer + 1, nextSlot) })),
      })
    }
  }
  const blown = planHooks(configs[0], configs, {})
  assert.equal(blown.ok, false)
  assert.equal(blown.reason, 'expansion-exceeded')
  assert.equal(blown.field.endsWith('.configId'), true)

  const depth = 10
  const chain = Array.from({ length: depth }, (_, i) => ({
    configId: `c${i}`,
    command: `cmd${i}`,
    hooks: i === depth - 1 ? [] : [{ kind: 'reference', configId: `c${i + 1}` }],
  }))
  const planned = planHooks(chain[0], chain, {})
  assert.equal(planned.ok, true)
  // 深层依赖先执行:最先一步是最深处的主命令
  // 根配置自己的主命令不是准备步骤:只有被引用的 c1..c9 各出一主命令步,深层先执行
  assert.deepEqual(planned.steps.map((step) => step.command), Array.from({ length: depth - 1 }, (_, i) => `cmd${depth - 1 - i}`))
  assert.equal(planned.steps.every((step) => step.kind === 'reference'), true)
})

test('计划:引用配置主命令缺失时定位 command', () => {
  const target = { configId: 'gen', command: '' }
  const root = { configId: 'app', command: 'x', hooks: [{ kind: 'reference', configId: 'gen' }] }
  assert.deepEqual(planHooks(root, [root, target], {}), { ok: false, field: 'command', reason: 'command-missing', detail: 'app → gen' })
})

test('计划:引用配置的 profile 缺失或字段缺失按原定位传播并附链', () => {
  const ghost = { configId: 'gen', sdkProfileId: 'ghost' }
  const root = { configId: 'app', command: 'x', hooks: [{ kind: 'reference', configId: 'gen' }] }
  assert.deepEqual(planHooks(root, [root, ghost], goSettings), { ok: false, field: 'sdkProfileId', reason: 'sdk-profile-not-found', detail: 'app → gen' })
  const incomplete = { configId: 'gen', sdkProfileId: 'go', sdkValues: { buildArgs: [], programArgs: [] } }
  assert.deepEqual(planHooks(root, [root, incomplete], goSettings), { ok: false, field: 'output', reason: '缺少可执行文件值', detail: 'app → gen' })
})

test('计划:更深一层失败的 detail 含完整引用链', () => {
  const a = { configId: 'a', command: 'a', hooks: [{ kind: 'reference', configId: 'b' }] }
  const b = { configId: 'b', command: 'b', hooks: [{ kind: 'reference', configId: 'ghost' }] }
  assert.deepEqual(planHooks(a, [a, b], {}), { ok: false, field: 'hooks[0].configId', reason: 'reference-missing', detail: 'a → b → ghost' })
})

// ---------- planHooks · 形状与入参 ----------

test('计划:hooks 形状失败带链返回', () => {
  const config = { configId: 'app', command: 'x', hooks: [{ kind: 'weird' }] }
  assert.deepEqual(planHooks(config, [config], {}), { ok: false, field: 'hooks[0].kind', reason: 'unknown-kind', detail: 'app' })
})

test('计划:配置不是对象时定位 config', () => {
  assert.deepEqual(planHooks(null, [], {}), { ok: false, field: 'config', reason: 'shape', detail: '' })
  assert.deepEqual(planHooks('x', [], {}), { ok: false, field: 'config', reason: 'shape', detail: '' })
})
