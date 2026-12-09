// 运行库池:探测、手工登记、按 id 解析、缺失报错不回落 PATH、池文件重定向。
// 探测一律注入 spawnImpl 桩,不真的去跑 java/dotnet;真实探测只在隔离宿主手工测。
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createRuntimePool,
  detectRuntimes,
  envOf,
  isAbsolutePath,
  mergeDetected,
  normalizePool,
  probeVersion,
  resolveRuntimeFile,
  RUNTIME_FILE_ENV,
  RUNTIME_KINDS,
} from '../src/lib/runtime.mjs'

// 桩 spawn:按命令名返回预设输出,并记录调用
function stubSpawn(table, calls = []) {
  return (file, args) => {
    calls.push({ file, args })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    const answer = table[file] ?? table[dirname(file).split(/[\\/]/u).pop()] ?? { code: 1, stdout: '', stderr: 'not found' }
    setImmediate(() => {
      if (answer.stdout) child.stdout.emit('data', Buffer.from(answer.stdout))
      if (answer.stderr) child.stderr.emit('data', Buffer.from(answer.stderr))
      child.emit('exit', answer.code ?? 0)
    })
    return child
  }
}

const tempRoot = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rd-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

// 造一个"存在的可执行文件":posix 宿主上 access(X_OK) 看的是执行位,
// 只写内容会让按宿主平台探测的用例在 Linux 上判成不存在,这里补上执行位
const touchExecutable = async (path) => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, 'stub', 'utf8')
  if (process.platform !== 'win32') await chmod(path, 0o755)
  return path
}

test('池文件位置:显式 options > env > DSH_HOME> run/runtimes.json', () => {
  assert.equal(resolveRuntimeFile({ file: 'C:/x/pool.json', env: { DSH_HOME: 'C:/home' } }), 'C:/x/pool.json')
  assert.equal(resolveRuntimeFile({ env: { [RUNTIME_FILE_ENV]: 'C:/env/pool.json', DSH_HOME: 'C:/home' } }), 'C:/env/pool.json')
  assert.equal(resolveRuntimeFile({ env: { [RUNTIME_FILE_ENV]: '  ', DSH_HOME: 'C:/home' } }), join('C:/home', 'run', 'runtimes.json'))
  assert.match(resolveRuntimeFile({ env: {} }), /[\\/]run[\\/]runtimes\.json$/u)
})

test('normalizePool:缺键补空数组、未知类型丢弃、重复 id 只留第一个', () => {
  const pool = normalizePool({
    node: [{ id: 'a', path: 'C:/n/a.exe' }, { id: 'a', path: 'C:/n/b.exe' }, { id: '', path: 'C:/n/c.exe' }],
    go: [{ id: 'g', path: 'C:/go/go.exe' }],
    // 非对象输入
    java: 'oops',
  })
  assert.deepEqual(Object.keys(pool), [...RUNTIME_KINDS])
  assert.deepEqual(pool.node.map((entry) => entry.path), ['C:/n/a.exe'])
  assert.deepEqual(pool.go, undefined)
  assert.deepEqual(pool.java, [])
  assert.deepEqual(normalizePool(null), { node: [], java: [], python: [], dotnet: [] })
})

test('probeVersion:三种真实输出形态都能取到版本号', async () => {
  const cases = [
    ['java', { stderr: 'openjdk version "17.0.9" 2023-10-17\nOpenJDK Runtime Environment' }, '17.0.9'],
    ['python', { stdout: 'Python 3.12.4\n' }, '3.12.4'],
    ['dotnet', { stdout: '8.0.404\n' }, '8.0.404'],
    ['node', { stdout: 'v20.11.0\n' }, '20.11.0'],
  ]
  const { RUNTIME_SPECS } = await import('../src/lib/runtime.mjs')
  for (const [kind, answer, expected] of cases) {
    const result = await probeVersion('x.exe', RUNTIME_SPECS[kind], { spawnImpl: stubSpawn({ 'x.exe': answer }) })
    assert.deepEqual(result, { ok: true, version: expected }, kind)
  }
})

test('probeVersion:输出里没有版本号 / 进程启动失败都回错误,不抛异常', async () => {
  const { RUNTIME_SPECS } = await import('../src/lib/runtime.mjs')
  const odd = await probeVersion('x.exe', RUNTIME_SPECS.node, { spawnImpl: stubSpawn({ 'x.exe': { stdout: 'what?' } }) })
  assert.equal(odd.ok, false)
  assert.match(odd.error, /没有版本号/u)

  const broken = await probeVersion('x.exe', RUNTIME_SPECS.node, {
    spawnImpl: () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      setImmediate(() => child.emit('error', new Error('ENOENT')))
      return child
    },
  })
  assert.equal(broken.ok, false)
  assert.match(broken.error, /ENOENT/u)
})

test('detectRuntimes:只认真实存在且能打印版本号的候选', async (t) => {
  const root = await tempRoot(t)
  const binDir = join(root, 'bin')
  const nodePath = await touchExecutable(join(binDir, 'node.exe'))
  const javaPath = await touchExecutable(join(root, 'jdk-17', 'bin', 'java.exe'))
  const detected = await detectRuntimes({
    // 常见安装位置经 ProgramFiles 这根指向临时目录;JAVA_HOME 指向其中一个 JDK 根
    env: { PATH: binDir, JAVA_HOME: join(root, 'jdk-17'), ProgramFiles: root },
    platform: 'win32',
    spawnImpl: stubSpawn({
      [nodePath]: { stdout: 'v22.1.0\n' },
      [javaPath]: { stderr: 'openjdk version "17.0.9" 2023-10-17\n' },
      // PATH 上没有 python,dotnet 也没有
    }),
  })
  assert.deepEqual(detected.node, [{ path: nodePath, version: '22.1.0' }])
  assert.deepEqual(detected.python, [])
  assert.deepEqual(detected.dotnet, [])
  // java 经"常见目录下的每个子目录 bin" 展开才探到
  assert.deepEqual(detected.java, [{ path: javaPath, version: '17.0.9' }])
})

test('detectRuntimes:JAVA_HOME 指向 JDK 根时也能探到 bin/java', async (t) => {
  const root = await tempRoot(t)
  const javaPath = await touchExecutable(join(root, 'jdk-21', 'bin', 'java.exe'))
  const detected = await detectRuntimes({
    kinds: ['java'],
    env: { PATH: '', JAVA_HOME: join(root, 'jdk-21') },
    platform: 'win32',
    spawnImpl: stubSpawn({ [javaPath]: { stderr: 'openjdk version "21.0.1" 2023-10-17\n' } }),
  })
  assert.deepEqual(detected.java, [{ path: javaPath, version: '21.0.1' }])
})

test('mergeDetected:同路径不重复登记,id 撞名自动加序号', () => {
  const pool = { node: [{ id: 'node20', path: 'C:/n/a.exe', version: '20.0.0', env: {} }], java: [], python: [], dotnet: [] }
  const { pool: merged, added } = mergeDetected(pool, {
    node: [
      { path: 'C:/n/a.exe', version: '20.0.0' },
      { path: 'C:/n/b.exe', version: '20.5.0' },
      { path: 'C:/n/c.exe', version: '22.0.0' },
    ],
    java: [],
    python: [],
    dotnet: [],
  })
  assert.deepEqual(merged.node.map((entry) => entry.id), ['node20', 'node20-2', 'node22'])
  assert.equal(added.length, 2)
})

test('envOf:按启动器找工具的方式映射,只有 java/dotnet 带 PATH', () => {
  assert.deepEqual(envOf('java', 'C:/jdks/jdk17/bin/java.exe'), { JAVA_HOME: 'C:/jdks/jdk17', PATH: 'C:/jdks/jdk17/bin' })
  assert.deepEqual(envOf('dotnet', 'C:/dotnet/dotnet.exe'), { DOTNET_ROOT: 'C:/dotnet', PATH: 'C:/dotnet' })
  // node/python 不加 PATH:宿主自己的 node_modules 挂在宿主那份 node 上,换 PATH 会把宿主副作用带进子进程
  assert.deepEqual(envOf('node', 'C:/nvm/node.exe'), {})
  assert.deepEqual(envOf('go', 'C:/go/go.exe'), {})
})

test('isAbsolutePath:Windows 认盘符与 UNC,posix 认斜杠开头', () => {
  // 平台显式给出: 不传就落到宿主 platform, 同一份断言在 Linux CI 上判的会是另一套语义
  assert.equal(isAbsolutePath('C:/a/b.exe', 'win32'), true)
  assert.equal(isAbsolutePath('C:\\a\\b.exe', 'win32'), true)
  assert.equal(isAbsolutePath('\\\\server\\share\\a.exe', 'win32'), true)
  assert.equal(isAbsolutePath('a/b.exe', 'win32'), false)
  assert.equal(isAbsolutePath('/usr/bin/node', 'linux'), true)
  assert.equal(isAbsolutePath('usr/bin/node', 'linux'), false)
  // 同一路径在两个平台上的结论必须相反, 否则"按平台解析"就是空话
  assert.equal(isAbsolutePath('/usr/bin/node', 'win32'), false)
  assert.equal(isAbsolutePath('C:/a/b.exe', 'linux'), false)
})

test('登记:类型/id/path 校验,同一类型内 id 唯一', async (t) => {
  const root = await tempRoot(t)
  const pool = createRuntimePool({ file: join(root, 'runtimes.json'), env: {}, logger: { info() {} } })
  const nodePath = await touchExecutable(join(root, 'node.exe'))

  assert.equal((await pool.register({ kind: 'go', id: 'g', path: nodePath })).error.code, 'runtime/kind')
  assert.equal((await pool.register({ kind: 'node', id: '', path: nodePath })).error.code, 'runtime/id')
  assert.equal((await pool.register({ kind: 'node', id: 'n', path: 'relative/node.exe' })).error.code, 'runtime/path')

  const created = await pool.register({ kind: 'node', id: 'n20', label: 'Node 20', path: nodePath })
  assert.equal(created.ok, true)
  assert.equal(created.value.id, 'n20')
  assert.equal((await pool.register({ kind: 'node', id: 'n20', path: nodePath })).error.code, 'runtime/duplicate')

  const reloaded = await createRuntimePool({ file: join(root, 'runtimes.json'), env: {} }).load()
  assert.equal(reloaded.value.node[0].label, 'Node 20')
})

test('按 id 解析:命中返回 path 与 env;未登记明确报错,不回落 PATH', async (t) => {
  const root = await tempRoot(t)
  const nodePath = await touchExecutable(join(root, 'node.exe'))
  const pool = createRuntimePool({ file: join(root, 'runtimes.json'), env: {} })
  await pool.register({ kind: 'node', id: 'n20', path: nodePath })

  const found = await pool.resolve('n20')
  assert.equal(found.ok, true)
  assert.equal(found.value.path, nodePath)
  assert.equal(found.value.kind, 'node')

  const missing = await pool.resolve('jdk17')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'runtime/not-found')
  // 关键:错误里不能出现"改用 PATH 上的同名程序"这类回落
  assert.doesNotMatch(missing.error.message, /PATH/u)
})

test('按 id 解析:登记过但文件已删除 → runtime/missing,同样不回落', async (t) => {
  const root = await tempRoot(t)
  const javaPath = await touchExecutable(join(root, 'bin', 'java.exe'))
  const pool = createRuntimePool({ file: join(root, 'runtimes.json'), env: {} })
  await pool.register({ kind: 'java', id: 'jdk17', path: javaPath })
  await rm(javaPath, { force: true })
  const result = await pool.resolve('jdk17')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'runtime/missing')
  assert.match(result.error.message, /不存在/u)
})

test('按 id 解析:kind 限定只在指定类型里找', async (t) => {
  const root = await tempRoot(t)
  const nodePath = await touchExecutable(join(root, 'node.exe'))
  const pool = createRuntimePool({ file: join(root, 'runtimes.json'), env: {} })
  await pool.register({ kind: 'node', id: 'shared', path: nodePath })
  assert.equal((await pool.resolve('shared', { kind: 'node' })).ok, true)
  assert.equal((await pool.resolve('shared', { kind: 'java' })).error.code, 'runtime/not-found')
})

test('探测并入池:dryRun 不落盘,落盘版写入文件', async (t) => {
  const root = await tempRoot(t)
  const binDir = join(root, 'bin')
  const nodePath = await touchExecutable(join(binDir, 'node.exe'))
  const file = join(root, 'runtimes.json')
  const pool = createRuntimePool({
    file,
    env: { PATH: binDir },
    platform: 'win32',
    spawnImpl: stubSpawn({ [nodePath]: { stdout: 'v22.1.0\n' } }),
  })

  const dry = await pool.detect({ save: false })
  assert.equal(dry.ok, true)
  assert.equal(dry.added.length, 1)
  await assert.rejects(readFile(file, 'utf8'), /ENOENT/u)

  const saved = await pool.detect()
  assert.equal(saved.added.length, 1)
  const text = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(text.node[0].path, nodePath)
  // 再过一遍:同路径不重复加
  const again = await pool.detect()
  assert.deepEqual(again.added, [])
})

test('池文件损坏:读路径回结构化错误,不抛异常', async (t) => {
  const root = await tempRoot(t)
  const file = join(root, 'runtimes.json')
  await writeFile(file, '{ broken', 'utf8')
  const pool = createRuntimePool({ file, env: {} })
  const loaded = await pool.load()
  assert.equal(loaded.ok, false)
  assert.equal(loaded.error.code, 'runtime/read')
  assert.equal((await pool.resolve('n20')).ok, false)
})