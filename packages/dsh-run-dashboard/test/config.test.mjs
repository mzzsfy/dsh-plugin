// config:JSONC 读写、字段校验、形态互斥、stopSignal 平台合法性(PROBE P1 缺陷 2/3)。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CONFIG_RELATIVE_PATH,
  configPath,
  findConfiguration,
  loadConfigs,
  parseJsonc,
  saveConfigs,
  stopSignalsFor,
  stringifyJsonc,
  validateConfigDocument,
  validateConfiguration,
  WIN32_STOP_SIGNALS,
  POSIX_STOP_SIGNALS,
} from '../src/lib/config.mjs'

const minimal = (overrides = {}) => ({ id: 'demo', run: { command: 'node', args: ['-v'] }, ...overrides })

const errorOf = (result) => {
  assert.equal(result.ok, false, `期望失败, 实际通过: ${JSON.stringify(result.value)}`)
  return result.error
}

test('parseJsonc:剥行注释、块注释与尾逗号,字符串内的 // , 原样保留', () => {
  const text = `{
    // 行注释
    "version": "1", /* 块注释 */
    "configurations": [
      { "id": "a", "run": { "command": "node", "args": ["http://x//y", "a,b"] } },
    ],
  }`
  const parsed = parseJsonc(text)
  assert.equal(parsed.version, '1')
  assert.equal(parsed.configurations.length, 1)
  assert.deepEqual(parsed.configurations[0].run.args, ['http://x//y', 'a,b'])
})

test('parseJsonc:字符串里的转义引号不打断字符串状态', () => {
  const parsed = parseJsonc('{ "a": "x\\"y // not a comment" }')
  assert.equal(parsed.a, 'x"y // not a comment')
})

test('parseJsonc:非法 JSON 直接抛错,由 loadConfigs 收敛成结构化错误', () => {
  assert.throws(() => parseJsonc('{ not json }'))
})

test('stringifyJsonc:稳定两空格缩进并带结尾换行', () => {
  const text = stringifyJsonc({ version: '1', configurations: [] })
  assert.equal(text, '{\n  "version": "1",\n  "configurations": []\n}\n')
})

test('最简配置合法:默认值回填(stopSignal/isService/build/name/env)', () => {
  const result = validateConfigDocument({ version: '1', configurations: [minimal()] })
  assert.equal(result.ok, true)
  const [config] = result.value.configurations
  assert.equal(config.stopSignal, 'SIGINT')
  assert.equal(config.isService, true)
  assert.equal(config.build, null)
  assert.equal(config.name, 'demo')
  assert.deepEqual(config.env, {})
})

test('configurations 必须存在且是数组,version 只接受 1', () => {
  assert.equal(errorOf(validateConfigDocument({})).code, 'config/document')
  assert.equal(errorOf(validateConfigDocument({ configurations: {} })).code, 'config/document')
  assert.equal(errorOf(validateConfigDocument(null)).code, 'config/document')
  assert.equal(errorOf(validateConfigDocument({ version: '2', configurations: [] })).code, 'config/version')
  assert.equal(validateConfigDocument({ configurations: [] }).ok, true)
})

test('id 规则与重复检测', () => {
  assert.equal(errorOf(validateConfiguration({ id: '-bad', run: { command: 'node' } })).code, 'config/id')
  assert.equal(errorOf(validateConfiguration({ id: 'has space', run: { command: 'node' } })).code, 'config/id')
  assert.equal(validateConfiguration({ id: 'spring-boot:demo', run: { command: 'java' } }).ok, true)
  const duplicate = validateConfigDocument({ configurations: [minimal(), minimal()] })
  assert.equal(errorOf(duplicate).code, 'config/duplicate')
})

test('command + args 与 shellCommand 互斥:同时出现即拒绝', () => {
  const result = validateConfiguration({ id: 'x', run: { command: 'node', args: [], shellCommand: 'echo hi' } })
  const error = errorOf(result)
  assert.equal(error.code, 'config/exclusive')
  assert.match(error.path, /\.shellCommand$/)
})

test('command 与 shellCommand 都不给同样拒绝', () => {
  assert.equal(errorOf(validateConfiguration({ id: 'x', run: {} })).code, 'config/command-missing')
  assert.equal(errorOf(validateConfiguration({ id: 'x' })).code, 'config/run')
  assert.equal(errorOf(validateConfiguration({ id: 'x', run: { command: '   ' } })).code, 'config/type')
})

test('字段类型:args 字符串数组、env 键值、readyPattern 正则、build.timeoutMs 正整数', () => {
  assert.equal(errorOf(validateConfiguration({ id: 'x', run: { command: 'node', args: [1] } })).code, 'config/type')
  assert.equal(errorOf(validateConfiguration({ id: 'x', run: { command: 'node' }, env: { '1BAD': 'v' } })).code, 'config/type')
  assert.equal(errorOf(validateConfiguration({ id: 'x', run: { command: 'node' }, readyPattern: '(' })).code, 'config/regex')
  assert.equal(errorOf(validateConfiguration({ id: 'x', run: { command: 'node' }, build: { command: 'mvn', timeoutMs: 0 } })).code, 'config/type')
  assert.equal(errorOf(validateConfiguration({ id: 'x', run: { command: 'node' }, isService: 'yes' })).code, 'config/type')
  assert.equal(validateConfiguration({ id: 'x', run: { command: 'node' }, build: { command: 'mvn' }, readyPattern: '\\bready\\b' }).ok, true)
})

test('stopSignal:win32 只允许 SIGINT / KILL,SIGTERM 必须报错拒绝', () => {
  assert.deepEqual([...WIN32_STOP_SIGNALS], ['SIGINT', 'KILL'])
  assert.equal(validateConfiguration(minimal({ stopSignal: 'SIGINT' }), { platform: 'win32' }).ok, true)
  assert.equal(validateConfiguration(minimal({ stopSignal: 'KILL' }), { platform: 'win32' }).ok, true)

  // PROBE P1 缺陷 2/3:SIGTERM 在 Windows PTY 上不送达,SIGTSTP/SIGHUP 直接抛错
  for (const signal of ['SIGTERM', 'SIGKILL', 'SIGTSTP', 'SIGHUP', 'sigint', '']) {
    const error = errorOf(validateConfiguration(minimal({ stopSignal: signal }), { platform: 'win32' }))
    assert.equal(error.code, 'config/stop-signal', signal)
    assert.match(error.message, /win32/, signal)
    assert.match(error.message, /SIGINT \/ KILL/, signal)
  }
})

test('stopSignal:posix 允许 SIGINT / SIGTERM / SIGKILL', () => {
  assert.deepEqual([...POSIX_STOP_SIGNALS], ['SIGINT', 'SIGTERM', 'SIGKILL'])
  for (const signal of POSIX_STOP_SIGNALS) {
    assert.equal(validateConfiguration(minimal({ stopSignal: signal }), { platform: 'linux' }).ok, true, signal)
  }
  // KILL 是 Windows 写法,posix 只认 SIGKILL
  assert.equal(errorOf(validateConfiguration(minimal({ stopSignal: 'KILL' }), { platform: 'linux' })).code, 'config/stop-signal')
})

test('stopSignalsFor:按平台给出白名单', () => {
  assert.deepEqual([...stopSignalsFor('win32')], ['SIGINT', 'KILL'])
  assert.deepEqual([...stopSignalsFor('linux')], ['SIGINT', 'SIGTERM', 'SIGKILL'])
  assert.deepEqual([...stopSignalsFor('darwin')], ['SIGINT', 'SIGTERM', 'SIGKILL'])
})

test('saveConfigs / loadConfigs:往返一致,目录不存在时自动建', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-config-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const document = {
    version: '1',
    configurations: [{
      id: 'spring-boot:demo',
      name: 'demo',
      type: 'java',
      build: { command: 'mvn -q compile', cwd: '${workspace}' },
      run: { command: 'java', args: ['-cp', '${workspace}/target/classes', 'com.demo.Main'] },
      env: { PORT: '8080' },
      stopSignal: 'SIGINT',
    }],
  }
  const saved = await saveConfigs(workspace, document)
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.equal(configPath(workspace).endsWith(CONFIG_RELATIVE_PATH), true)

  const loaded = await loadConfigs(workspace)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.exists, true)
  assert.equal(loaded.value.configurations[0].id, 'spring-boot:demo')
  assert.deepEqual(loaded.value.configurations[0].run.args, ['-cp', '${workspace}/target/classes', 'com.demo.Main'])

  const text = await readFile(configPath(workspace), 'utf8')
  assert.match(text, /"version": "1"/)
})

test('loadConfigs:文件不存在按空配置处理,不算错误', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-config-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const loaded = await loadConfigs(workspace)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.exists, false)
  assert.deepEqual(loaded.value.configurations, [])
})

test('loadConfigs:语法错误与校验错误都返回结构化错误,带上文件路径', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-config-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const file = configPath(workspace)
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(workspace, '.dsh', 'run'), { recursive: true })

  await writeFile(file, '{ broken', 'utf8')
  const syntax = await loadConfigs(workspace)
  assert.equal(syntax.ok, false)
  assert.equal(syntax.error.code, 'config/syntax')
  assert.match(syntax.error.path, /configs\.json$/)

  await writeFile(file, JSON.stringify({ configurations: [{ id: 'x', run: { command: 'node' }, stopSignal: 'SIGTERM' }] }), 'utf8')
  const invalid = await loadConfigs(workspace, { platform: 'win32' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'config/stop-signal')
})

test('saveConfigs:校验不过时不落盘', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-config-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const saved = await saveConfigs(workspace, { configurations: [{ id: 'x', run: {} }] })
  assert.equal(saved.ok, false)
  const loaded = await loadConfigs(workspace)
  assert.equal(loaded.exists, false)
})

test('findConfiguration:按 id 取配置项', () => {
  const document = { configurations: [minimal({ id: 'a' }), minimal({ id: 'b' })] }
  assert.equal(findConfiguration(document, 'b').id, 'b')
  assert.equal(findConfiguration(document, 'zzz'), undefined)
})

test('校验是纯函数:同一批配置反复校验结果不变(正则不带 g,lastIndex 不会残留)', () => {
  const document = {
    version: '1',
    configurations: [
      { id: 'npm:start', run: { command: 'npm', args: ['run', 'start'] } },
      { id: 'a.b_c-d', run: { command: 'node', args: ['x.js'] }, env: { PORT: '1' } },
    ],
  }
  for (let round = 0; round < 5; round += 1) {
    const result = validateConfigDocument(document)
    assert.equal(result.ok, true, `第 ${round + 1} 轮: ${JSON.stringify(result.error)}`)
    // 单条校验与整份校验交替调用也不互相污染
    assert.equal(validateConfiguration(document.configurations[0]).ok, true)
  }
})
