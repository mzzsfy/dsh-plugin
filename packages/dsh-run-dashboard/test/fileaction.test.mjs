// fileaction.mjs 单测:路径拆解、语言识别、Java 主类推导、类路径解析、启动文档构造。
// 全是纯函数,不碰磁盘与 HTTP;路由层的行为在 routes.test.mjs 里过真实注册表。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  describePath,
  directoryProbe,
  JAVA_CLASSPATH_MARKERS,
  javaClasspathOf,
  javaMainClassOf,
  labelOf,
  languageOf,
  LANGUAGE_LABEL,
  probeFile,
  relativeTo,
  runSpecOf,
  RUN_FILE_ROUTE,
  SUPPORTED_HINT,
  WORKSPACE_VAR,
} from '../src/lib/fileaction.mjs'
import { expandCommandSpec, expandVars } from '../src/lib/vars.mjs'
import { validateConfiguration } from '../src/lib/config.mjs'

// 一份配平齐全的上下文:模板里的 ${workspace} / ${mainClass} 都能展开
const CONTEXT = { workspace: '/w/demo', userHome: '/home/u', env: {} }
// 被测路径统一造在工作目录下,与路由层实际给出的形状一致
const at = (file) => `/w/demo/${file}`

test('路由常量:运行当前文件是 /runs/file 子路径,不占用按 configId 启动的 /runs', () => {
  assert.equal(RUN_FILE_ROUTE, '/api/run-dashboard/runs/file')
})

test('describePath:windows 与 posix 两种分隔符都归一成正斜杠', () => {
  const win = describePath('C:\\work\\proj\\src\\main.js')
  assert.equal(win.ok, true)
  assert.equal(win.value.absolutePath, 'C:/work/proj/src/main.js')
  assert.equal(win.value.directory, 'C:/work/proj/src')
  assert.equal(win.value.fileName, 'main.js')
  assert.equal(win.value.extension, '.js')

  const posix = describePath('/srv/app/main.py')
  assert.equal(posix.value.directory, '/srv/app')
  assert.equal(posix.value.extension, '.py')
})

test('describePath:扩展名小写化,大小写混写的 .JAVA 也认', () => {
  assert.equal(describePath('/w/A.JAVA').value.extension, '.java')
  assert.equal(languageOf('/w/A.JAVA').value.language, 'java')
})

test('describePath:没有扩展名时 extension 为空串而不是 undefined', () => {
  assert.equal(describePath('/w/demo/Makefile').value.extension, '')
})

test('describePath:相对路径、空路径、指向目录的路径、缺目录的根路径全部拒绝', () => {
  for (const bad of ['src/main.js', '', '   ', null, 42, '/w/demo/', 'main.js']) {
    const result = describePath(bad)
    assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(bad)}`)
    assert.equal(result.error.code, 'file/path')
    assert.ok(result.error.message.length > 0)
  }
})

test('languageOf:四类语言的扩展名映射', () => {
  const cases = [
    ['a.js', 'node'], ['a.mjs', 'node'], ['a.ts', 'node'],
    ['a.java', 'java'], ['a.py', 'python'], ['a.go', 'go'],
  ]
  for (const [file, language] of cases) {
    const result = languageOf(at(file))
    assert.equal(result.ok, true, file)
    assert.equal(result.value.language, language, file)
    assert.equal(result.value.label, LANGUAGE_LABEL[language], file)
  }
})

test('languageOf:不支持的类型给明确错误,并列出可运行扩展名', () => {
  for (const file of ['a.rs', 'a.c', 'a.rb', 'a.Makefile', 'a.jsx', 'a.pyc']) {
    const result = languageOf(at(file))
    assert.equal(result.ok, false, file)
    assert.equal(result.error.code, 'file/unsupported')
    assert.ok(result.error.message.includes(SUPPORTED_HINT), '错误文案要列出可运行类型')
  }
})

test('labelOf:支持的类型给语言名,不支持给 null(按钮据此禁用)', () => {
  assert.equal(labelOf(at('main.go')), 'Go')
  assert.equal(labelOf(at('main.rs')), null)
  assert.equal(labelOf('relative/x.ts'), null)
})

test('javaMainClassOf:标准 Maven 源码根之后的目录链即包名', () => {
  const result = javaMainClassOf(at('src/main/java/com/demo/App.java'))
  assert.equal(result.ok, true)
  assert.equal(result.value.mainClass, 'com.demo.App')
  // 多模块工程:源码根可以出现在任意深度,取第一处命中
  assert.equal(javaMainClassOf(at('module-a/src/main/java/com/demo/Main.java')).value.mainClass, 'com.demo.Main')
  assert.equal(javaMainClassOf(at('src/java/com/demo/Main.java')).value.mainClass, 'com.demo.Main')
  assert.equal(javaMainClassOf(at('src/test/java/com/demo/Case.java')).value.mainClass, 'com.demo.Case')
})

test('javaMainClassOf:标准根之下直接放类文件时仍按容器目录链推导', () => {
  // src/main/java/App.java 后面没有包目录:没有任何可截的边界,除文件名外每段都合法,
  // 于是整条目录链就是推导结果。推错了至少还是稳定输出;这里锁死口径,改动要走测试
  const result = javaMainClassOf(at('src/main/java/App.java'))
  assert.equal(result.ok, true)
  assert.equal(result.value.mainClass, 'w.demo.src.main.java.App')
})

test('javaMainClassOf:不在标准源码树里时从第一个合法包目录起算,盘符与容器路径不进包名', () => {
  const result = javaMainClassOf('C:\\work\\proj\\com\\demo\\Hello.java')
  assert.equal(result.ok, true)
  assert.equal(result.value.mainClass, 'work.proj.com.demo.Hello')
  assert.ok(!result.value.mainClass.includes(':'), '盘符不得进入包名')
  const posix = javaMainClassOf('/srv/app/com/demo/Hello.java')
  assert.equal(posix.value.mainClass, 'srv.app.com.demo.Hello')
  // 盘符之后直接是包目录
  assert.equal(javaMainClassOf('C:\\com\\demo\\App.java').value.mainClass, 'com.demo.App')
})

test('javaMainClassOf:包链中途出现非法目录段时拒绝,并把已知前缀与类名给出来', () => {
  // 2024-demo 不是合法包名,但它是容器路径:从它往后推出来的 com.demo.App 才是真包名,
  // 插件无处得知边界,只能报错并提示用户在配置里显式声明
  const result = javaMainClassOf('C:/work/2024-demo/src/com/demo/App.java')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'file/main-class')
  assert.ok(result.error.message.includes('2024-demo'), '错误文案要点名那一节目录')
  assert.ok(result.error.message.includes('src.com.demo.App'), '错误文案要给出推导到的候选类名')
})

test('javaMainClassOf:非法类名、非法包目录、无目录、非 java 文件都拒绝', () => {
  const bad = [
    [at('src/main/java/com/demo/1App.java'), 'file/main-class'],
    [at('src/main/java/com/demo/App.py'), 'file/language'],
    [at('src/main/java/my-app/App.java'), 'file/main-class'],
    ['C:\\App.java', 'file/main-class'],
  ]
  for (const [path, code] of bad) {
    const result = javaMainClassOf(path)
    assert.equal(result.ok, false, path)
    assert.equal(result.error.code, code, path)
  }
})

test('javaClasspathOf:声明的编译产物优先,不做探测', async () => {
  const probed = []
  const result = await javaClasspathOf({ compiledDir: '/w/demo/out/classes', isDirectory: (marker) => { probed.push(marker); return true } })
  assert.equal(result.ok, true)
  assert.equal(result.value.classpath, '/w/demo/out/classes')
  assert.equal(result.value.source, 'project')
  assert.deepEqual(probed, [], '有声明时不应再探测磁盘')
})

test('javaClasspathOf:缺声明时按常见目录探测,命中即用工作目录投影表达', async () => {
  const result = await javaClasspathOf({ isDirectory: (marker) => marker === 'build/classes/java/main' })
  assert.equal(result.ok, true)
  assert.equal(result.value.classpath, `${WORKSPACE_VAR}/build/classes/java/main`)
  assert.equal(result.value.source, 'detected')
  // 探测可以是异步的:真实实现走 stat,必须 await 到结果再判定
  const asyncProbe = await javaClasspathOf({ isDirectory: async (marker) => marker === 'target/classes' })
  assert.equal(asyncProbe.ok, true)
  assert.equal(asyncProbe.value.classpath, `${WORKSPACE_VAR}/target/classes`)
})

test('javaClasspathOf:两个候选都没有时报错,不猜类路径', async () => {
  const result = await javaClasspathOf({ directory: 'C:/w/demo', isDirectory: () => false })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'file/classpath')
  for (const marker of JAVA_CLASSPATH_MARKERS) assert.ok(result.error.message.includes(marker), '错误要列出探测过的目录')
  // 没有注入探测器时同样不猜
  assert.equal((await javaClasspathOf()).ok, false)
})

test('relativeTo:工作目录内的文件给相对路径,目录段比较而不是字符串前缀', () => {
  assert.equal(relativeTo('/w/demo', '/w/demo/src/a.js'), 'src/a.js')
  assert.equal(relativeTo('/w/demo/', '/w/demo/a.js'), 'a.js')
  // 同名前缀不算在内:/w/demo2 不是 /w/demo 的子目录
  assert.equal(relativeTo('/w/demo', '/w/demo2/a.js'), null)
  // 工作目录自身、上级目录都不可表达
  assert.equal(relativeTo('/w/demo', '/w/demo'), null)
  assert.equal(relativeTo('/w/demo', '/w/x.js'), null)
  // windows:盘符大小写不敏感,其余目录段逐字比较
  assert.equal(relativeTo('C:\\work\\proj', 'c:/work/proj/a.js'), 'a.js')
  assert.equal(relativeTo('C:\\work\\proj', 'D:/work/proj/a.js'), null)
  assert.equal(relativeTo('C:\\work\\Proj', 'C:/work/proj/a.js'), null)
  assert.equal(relativeTo('', '/w/a.js'), null)
})

test('runSpecOf:文件在工作目录内用投影,工作目录外退回绝对路径', async () => {
  const inside = await runSpecOf('/w/demo/src/a.js', { workspace: '/w/demo' })
  assert.deepEqual(inside.value.run, { command: 'node', args: ['${workspace}/src/a.js'] })
  const outside = await runSpecOf('/elsewhere/a.js', { workspace: '/w/demo' })
  assert.deepEqual(outside.value.run, { command: 'node', args: ['/elsewhere/a.js'] })
  // 不给工作目录时一律绝对路径:启动时 workspace 与文件目录未必是同一棵树
  assert.deepEqual((await runSpecOf('/w/demo/a.js')).value.run, { command: 'node', args: ['/w/demo/a.js'] })
})

test('runSpecOf:node / python / go 三条命令形态(工作目录内用投影)', async () => {
  const options = { workspace: '/w/demo' }
  assert.deepEqual((await runSpecOf(at('a.js'), options)).value, { name: 'a.js', type: 'node', run: { command: 'node', args: ['${workspace}/a.js'] } })
  assert.deepEqual((await runSpecOf(at('a.mjs'), options)).value.run, { command: 'node', args: ['${workspace}/a.mjs'] })
  assert.deepEqual((await runSpecOf(at('a.ts'), options)).value.run, { command: 'node', args: ['${workspace}/a.ts'] })
  assert.deepEqual((await runSpecOf(at('a.py'), options)).value.run, { command: 'python', args: ['${workspace}/a.py'] })
  assert.deepEqual((await runSpecOf(at('a.go'), options)).value.run, { shellCommand: 'go run ${workspace}/a.go' })
  // 子目录里的文件,投影要带上子目录:只取文件名会把命令指向工作目录根
  assert.deepEqual((await runSpecOf(at('tools/b.py'), options)).value.run, { command: 'python', args: ['${workspace}/tools/b.py'] })
})

test('runSpecOf:java 的 mainClass 是顶层字段,args 只引用它的投影(D12)', async () => {
  const result = await runSpecOf(at('src/main/java/com/demo/App.java'), { isDirectory: (marker) => marker === 'target/classes' })
  assert.equal(result.ok, true)
  const spec = result.value
  assert.equal(spec.type, 'java')
  assert.equal(spec.mainClass, 'com.demo.App', 'mainClass 必须是顶层字段')
  assert.deepEqual(spec.run, { command: 'java', args: ['-cp', '${workspace}/target/classes', '${mainClass}'] })
  assert.ok(!JSON.stringify(spec.run).includes('com.demo.App'), 'run 段里不写死类名,只引用 ${mainClass}')
})

test('runSpecOf:不支持的类型原样返回语言错误', async () => {
  const result = await runSpecOf(at('a.rs'))
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'file/unsupported')
})

test('runSpecOf 的产物能通过配置校验,且变量展开后命令完整', async () => {
  const spec = (await runSpecOf(at('src/main/java/com/demo/App.java'), { classpath: '${workspace}/target/classes' })).value
  const entry = { id: 'file:temporary', cwd: '${workspace}', ...spec }
  const validated = validateConfiguration(entry, { platform: 'linux' })
  assert.equal(validated.ok, true, JSON.stringify(validated.error ?? ''))
  assert.equal(validated.value.mainClass, 'com.demo.App')
  assert.equal(validated.value.stopSignal, 'SIGINT')

  const context = { ...CONTEXT, mainClass: validated.value.mainClass, file: '/w/demo/App.java' }
  const expanded = expandCommandSpec(validated.value.run, context)
  assert.deepEqual(expanded, { command: 'java', args: ['-cp', '/w/demo/target/classes', 'com.demo.App'] })

  // node 形态同样要过校验:结构化命令 + 投影路径
  const node = validateConfiguration({ id: 'file:n', cwd: '${workspace}', ...(await runSpecOf(at('a.js'))).value }, { platform: 'win32' })
  assert.equal(node.ok, true)
  assert.deepEqual(expandVars(node.value.run.args[0], CONTEXT), '/w/demo/a.js')
  // go 形态走 shellCommand,同样过校验
  const go = validateConfiguration({ id: 'file:g', cwd: '${workspace}', ...(await runSpecOf(at('a.go'))).value }, { platform: 'win32' })
  assert.equal(go.ok, true)
  assert.equal(expandVars(go.value.run.shellCommand, CONTEXT), 'go run /w/demo/a.go')
})

test('probeFile:不存在的路径放行(绝对路径可能属于别处),kind 标成 missing', async () => {
  const result = await probeFile('/definitely/not/here/a.js')
  assert.equal(result.ok, true)
  assert.equal(result.kind, 'missing')
  assert.equal(result.directory, '/definitely/not/here')
})

test('probeFile:相对路径直接拒绝,不落到 stat', async () => {
  let probed = 0
  const result = await probeFile('src/a.js', { statImpl: async () => { probed += 1; return { isFile: () => true } } })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'file/path')
  assert.equal(probed, 0, '非法路径不该碰磁盘')
})

test('probeFile:目录与特殊文件分得开,非 ENOENT 错误如实上报', async () => {
  const dir = await probeFile('/w/demo/sub', { statImpl: async () => ({ isFile: () => false, isDirectory: () => true }) })
  assert.equal(dir.kind, 'directory')
  const other = await probeFile('/w/demo/pipe', { statImpl: async () => ({ isFile: () => false, isDirectory: () => false }) })
  assert.equal(other.kind, 'other')
  const denied = await probeFile('/w/demo/secret.js', { statImpl: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'file/stat')
})

test('probeFile + directoryProbe:真实文件系统上走通一次(文件/目录/缺失三态)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'rd-fileaction-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'target', 'classes'), { recursive: true })
  await writeFile(join(root, 'main.py'), 'print(1)\n', 'utf8')

  const file = await probeFile(join(root, 'main.py'))
  assert.equal(file.kind, 'file')
  const directory = await probeFile(join(root, 'target'))
  assert.equal(directory.kind, 'directory')
  const missing = await probeFile(join(root, 'gone.js'))
  assert.equal(missing.kind, 'missing')

  // 目录探测按同一棵目录树判断 java 编译产物
  const hits = []
  for (const marker of JAVA_CLASSPATH_MARKERS) hits.push(await directoryProbe(root)(marker))
  assert.deepEqual(hits, [true, false], 'target/classes 存在,build/... 不存在')
})
