// sdk-profile 模型测试:校验定位与命令解析,全部基于声明式模板,不执行命令。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { validateSdkProfile, resolveSdkCommand } from '../src/model/sdk-profile.js'

// 契约文档里的示例 Go 定义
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

test('校验:契约示例 Go 定义通过', () => {
  assert.deepEqual(validateSdkProfile(goProfile), { ok: true })
})

test('校验:schemaVersion 不支持时定位到 schemaVersion', () => {
  const result = validateSdkProfile({ ...goProfile, schemaVersion: 2 })
  assert.equal(result.ok, false)
  assert.equal(result.field, 'schemaVersion')
})

test('校验:缺少标识与名称时各自定位', () => {
  for (const key of ['id', 'name']) {
    const profile = { ...goProfile }
    delete profile[key]
    const result = validateSdkProfile(profile)
    assert.equal(result.ok, false)
    assert.equal(result.field, key)
  }
})

test('校验:未知字段类型定位到字段标识', () => {
  const profile = {
    ...goProfile,
    fields: [{ id: 'entry', name: '入口', type: 'mystery' }],
  }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'entry')
  assert.match(result.reason, /未知字段类型/)
})

test('校验:字段缺少类型同样定位到字段标识', () => {
  const profile = {
    ...goProfile,
    fields: [{ id: 'entry', name: '入口' }],
  }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'entry')
})

test('校验:重复字段标识定位到字段标识', () => {
  const profile = {
    ...goProfile,
    fields: [
      { id: 'source', name: '源文件', type: 'path' },
      { id: 'source', name: '源文件二', type: 'path' },
    ],
  }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'source')
  assert.match(result.reason, /重复/)
})

test('校验:引用未定义字段时定位到命令参数路径', () => {
  const profile = {
    ...goProfile,
    build: { executable: 'go', args: [{ field: 'ghost' }] },
  }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'build.args')
  assert.match(result.reason, /ghost/)
})

test('校验:单值引用指向参数数组字段被拒绝', () => {
  const profile = {
    ...goProfile,
    build: { executable: 'go', args: [{ field: 'buildArgs' }] },
  }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'build.args')
})

test('校验:展开引用指向单值字段被拒绝', () => {
  const profile = {
    ...goProfile,
    run: { executable: 'app', args: [{ spread: 'source' }] },
  }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'run.args')
})

test('校验:可执行文件引用参数数组字段被拒绝', () => {
  const profile = {
    ...goProfile,
    run: { executable: { field: 'programArgs' }, args: [] },
  }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'run.executable')
})

test('校验:可执行文件为空字符串被拒绝', () => {
  const profile = { ...goProfile, run: { executable: '', args: [] } }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'run.executable')
})

test('校验:适用阶段只能是 run/build/version', () => {
  const profile = {
    ...goProfile,
    fields: [{ id: 'source', name: '源文件', type: 'path', requiredFor: ['install'] }],
  }
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'source')
})

test('校验:字段列表不是数组时定位到 fields', () => {
  const result = validateSdkProfile({ ...goProfile, fields: 'source' })
  assert.equal(result.ok, false)
  assert.equal(result.field, 'fields')
})

test('校验:缺少 run 命令被拒绝', () => {
  const profile = { ...goProfile }
  delete profile.run
  const result = validateSdkProfile(profile)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'run')
})

test('校验:解释型模板可省略 build(Node 示例)', () => {
  const nodeProfile = {
    schemaVersion: 1,
    id: 'node',
    name: 'Node.js',
    version: { executable: 'node', args: ['--version'] },
    run: { executable: 'node', args: [{ spread: 'nodeArgs' }, { field: 'entry' }, { spread: 'programArgs' }] },
    fields: [
      { id: 'entry', name: '入口脚本', type: 'path', requiredFor: ['run'] },
      { id: 'nodeArgs', name: '运行库参数', type: 'args', optional: true },
      { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
    ],
  }
  assert.deepEqual(validateSdkProfile(nodeProfile), { ok: true })
})

test('校验:枚举字段必须提供不重复的选项值', () => {
  const missing = { ...goProfile, fields: [{ id: 'mode', name: '模式', type: 'enum' }] }
  assert.equal(validateSdkProfile(missing).field, 'mode')
  const duplicated = {
    ...goProfile,
    fields: [{ id: 'mode', name: '模式', type: 'enum', options: [{ value: 'fast' }, { value: 'fast' }] }],
  }
  const result = validateSdkProfile(duplicated)
  assert.equal(result.ok, false)
  assert.equal(result.field, 'mode')
  assert.match(result.reason, /重复/)
})

test('校验:枚举与开关的声明片段只能是常量参数', () => {
  const enumField = {
    ...goProfile,
    fields: [{ id: 'mode', name: '模式', type: 'enum', options: [{ value: 'fast', args: [{ field: 'source' }] }] }],
  }
  assert.equal(validateSdkProfile(enumField).field, 'mode')
  const switchField = {
    ...goProfile,
    fields: [{ id: 'watch', name: '监视', type: 'switch', args: ['--watch'] }, { id: 'bad', name: '坏开关', type: 'switch', args: [{ spread: 'watch' }] }],
  }
  assert.equal(validateSdkProfile(switchField).field, 'bad')
})

test('解析:build 按模板顺序产出参数,数组原序展开,含空格的单值保留为一个参数', () => {
  const result = resolveSdkCommand(goProfile, 'build', {
    source: 'src/main file.go',
    output: 'app.exe',
    buildArgs: ['-ldflags', '-s -w', '-trimpath'],
  })
  assert.deepEqual(result, {
    ok: true,
    command: 'go',
    args: ['build', '-ldflags', '-s -w', '-trimpath', '-o', 'app.exe', 'src/main file.go'],
  })
})

test('解析:run 阶段可执行文件来自路径字段值', () => {
  const result = resolveSdkCommand(goProfile, 'run', { output: 'app exe.exe', programArgs: ['--config', 'my conf.json'] })
  assert.deepEqual(result, { ok: true, command: 'app exe.exe', args: ['--config', 'my conf.json'] })
})

test('解析:version 阶段不受 values 影响', () => {
  assert.deepEqual(resolveSdkCommand(goProfile, 'version', {}), { ok: true, command: 'go', args: ['version'] })
})

test('解析:未知阶段直接拒绝', () => {
  const result = resolveSdkCommand(goProfile, 'install', {})
  assert.equal(result.ok, false)
  assert.equal(result.field, 'stage')
})

test('解析:非必填参数数组缺省或为空时不产生参数', () => {
  const absent = resolveSdkCommand(goProfile, 'build', { source: 'main.go', output: 'app.exe' })
  assert.deepEqual(absent, { ok: true, command: 'go', args: ['build', '-o', 'app.exe', 'main.go'] })
  const empty = resolveSdkCommand(goProfile, 'build', { source: 'main.go', output: 'app.exe', buildArgs: [], programArgs: [] })
  assert.deepEqual(empty, { ok: true, command: 'go', args: ['build', '-o', 'app.exe', 'main.go'] })
})

test('解析:必填字段缺失时定位到字段标识,run 与 build 口径一致', () => {
  const noOutputBuild = resolveSdkCommand(goProfile, 'build', { source: 'main.go' })
  assert.deepEqual(noOutputBuild, { ok: false, field: 'output', reason: '缺少必填字段值' })
  const noOutputRun = resolveSdkCommand(goProfile, 'run', {})
  // output 同时是 run 的可执行文件,定位字段一致,原因取更具体的可执行文件缺失
  assert.deepEqual(noOutputRun, { ok: false, field: 'output', reason: '缺少可执行文件值' })
  const noSource = resolveSdkCommand(goProfile, 'build', { output: 'app.exe' })
  assert.deepEqual(noSource, { ok: false, field: 'source', reason: '缺少必填字段值' })
})

test('解析:可执行文件字段值缺失时定位到该字段', () => {
  const profile = { schemaVersion: 1, id: 'go', name: 'Go', run: { executable: { field: 'output' }, args: [] }, fields: [{ id: 'output', name: '可执行文件', type: 'path' }] }
  const result = resolveSdkCommand(profile, 'run', {})
  assert.deepEqual(result, { ok: false, field: 'output', reason: '缺少可执行文件值' })
})

test('解析:解释型模板按运行库参数、入口脚本、程序参数的顺序解析', () => {
  const nodeProfile = {
    schemaVersion: 1,
    id: 'node',
    name: 'Node.js',
    version: { executable: 'node', args: ['--version'] },
    run: { executable: 'node', args: [{ spread: 'nodeArgs' }, { field: 'entry' }, { spread: 'programArgs' }] },
    fields: [
      { id: 'entry', name: '入口脚本', type: 'path', requiredFor: ['run'] },
      { id: 'nodeArgs', name: '运行库参数', type: 'args', optional: true },
      { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
    ],
  }
  const result = resolveSdkCommand(nodeProfile, 'run', { entry: 'server.js', nodeArgs: ['--experimental-vm-modules'], programArgs: ['--port', '3000'] })
  assert.deepEqual(result, { ok: true, command: 'node', args: ['--experimental-vm-modules', 'server.js', '--port', '3000'] })
})

test('解析:枚举按选中项输出声明片段', () => {
  const profile = {
    schemaVersion: 1,
    id: 'go',
    name: 'Go',
    run: { executable: 'go', args: [{ field: 'mode' }, { spread: 'programArgs' }] },
    fields: [
      { id: 'mode', name: '模式', type: 'enum', options: [{ value: 'fast', args: ['-gcflags', '-N -l'] }, { value: 'safe', args: ['-race'] }] },
      { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
    ],
  }
  const fast = resolveSdkCommand(profile, 'run', { mode: 'fast' })
  assert.deepEqual(fast, { ok: true, command: 'go', args: ['-gcflags', '-N -l'] })
  const safe = resolveSdkCommand(profile, 'run', { mode: 'safe', programArgs: ['serve'] })
  assert.deepEqual(safe, { ok: true, command: 'go', args: ['-race', 'serve'] })
  const invalid = resolveSdkCommand(profile, 'run', { mode: 'turbo' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.field, 'mode')
  assert.match(invalid.reason, /turbo/)
})

test('解析:开关打开输出片段,关闭不输出', () => {
  const profile = {
    schemaVersion: 1,
    id: 'go',
    name: 'Go',
    run: { executable: 'go', args: [{ field: 'watch' }, { spread: 'programArgs' }] },
    fields: [
      { id: 'watch', name: '监视', type: 'switch', args: ['-watch', '-interval', '2s'] },
      { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
    ],
  }
  assert.deepEqual(resolveSdkCommand(profile, 'run', { watch: true }), { ok: true, command: 'go', args: ['-watch', '-interval', '2s'] })
  assert.deepEqual(resolveSdkCommand(profile, 'run', { watch: false }), { ok: true, command: 'go', args: [] })
  const bad = resolveSdkCommand(profile, 'run', { watch: 'yes' })
  assert.equal(bad.ok, false)
  assert.equal(bad.field, 'watch')
})

test('解析:参数数组元素必须都是字符串', () => {
  const result = resolveSdkCommand(goProfile, 'run', { output: 'app.exe', programArgs: ['--ok', 42] })
  assert.equal(result.ok, false)
  assert.equal(result.field, 'programArgs')
})

test('解析:定义本身无效时直接返回校验错误,同形定位', () => {
  const broken = { ...goProfile, fields: [{ id: 'entry', name: '入口', type: 'mystery' }] }
  const result = resolveSdkCommand(broken, 'run', {})
  assert.equal(result.ok, false)
  assert.equal(result.field, 'entry')
  assert.match(result.reason, /未知字段类型/)
})
