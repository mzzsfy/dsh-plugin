// 项目扫描:六类工程的探测与建议配置;三条硬边界(深度 / 条目数 / 跳过目录)各有断言。
// 另外验证两条产品约束:只读不写(扫描前后工作区指纹一致)、同名不覆盖(落盘路由层)。
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  anchorSuggestion,
  mainClassOf,
  moduleOf,
  nameOfGoMod,
  nameOfToml,
  nodeSuggestions,
  SCAN_MAX_DEPTH,
  SCAN_MAX_ENTRIES,
  SKIP_DIRECTORIES,
  scanProject,
  toConfiguration,
  walkProject,
} from '../src/lib/scan.mjs'
import { validateConfigDocument, validateConfiguration } from '../src/lib/config.mjs'

// 在临时目录里铺一棵树:entries 形如 ['a/b/c.txt', 'text'] 或 ['dir/', undefined]
async function layout(t, entries) {
  const root = await mkdtemp(join(tmpdir(), 'rd-scan-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, content] of entries) {
    const absolute = join(root, ...path.split('/'))
    if (content === undefined) {
      await mkdir(absolute, { recursive: true })
      continue
    }
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, content, 'utf8')
  }
  return root
}

const PACKAGE_JSON = JSON.stringify({
  name: 'demo-app',
  scripts: {
    dev: 'vite',
    build: 'vite build',
    start: 'node server.js',
    test: 'node --test',
    postinstall: 'node fix.js',
    prepack: 'node pack.js',
  },
})

test('扫描边界常量:深度硬上限 / 条目 2000 / 跳过目录覆盖依赖与产物', () => {
  assert.equal(SCAN_MAX_DEPTH, 8)
  assert.equal(SCAN_MAX_ENTRIES, 2000)
  for (const name of ['node_modules', '.git', 'target', 'dist', '.venv']) {
    assert.ok(SKIP_DIRECTORIES.includes(name), `${name} 必须在跳过名单里`)
  }
})

test('walkProject:深度硬上限生效,超过的目录整支不进入', async (t) => {
  const root = await layout(t, [
    ['d1/d2/d3/deep.txt', 'x'],
    ['d1/d2/d3/d4/d5/never.txt', 'x'],
  ])
  const shallow = await walkProject(root, { maxDepth: 1 })
  assert.deepEqual(shallow.files, [])
  const capped = await walkProject(root, { maxDepth: 3 })
  assert.deepEqual(capped.files, ['d1/d2/d3/deep.txt'])
  // 默认边界(SCAN_MAX_DEPTH)下 Java 入口类能命中:路径 6 段在边界内
  const java = await layout(t, [
    ['pom.xml', '<project/>'],
    ['src/main/java/com/demo/Application.java', 'x'],
  ])
  const walked = await walkProject(java)
  assert.ok(walked.files.includes('src/main/java/com/demo/Application.java'), JSON.stringify(walked))
  // 更深的目录(超过默认边界)不再进入
  assert.ok(walked.reachedDepth <= SCAN_MAX_DEPTH)
})

test('walkProject:条目数上限触发截断并如实上报', async (t) => {
  const entries = []
  for (let index = 0; index < 30; index += 1) entries.push([`f${String(index).padStart(3, '0')}.txt`, 'x'])
  const root = await layout(t, entries)
  const capped = await walkProject(root, { maxEntries: 10 })
  assert.equal(capped.entries, 10)
  assert.equal(capped.truncated, true)
  assert.equal(capped.files.length, 10)
  // 边界内不截断
  const whole = await walkProject(root, { maxEntries: 100 })
  assert.equal(whole.truncated, false)
  assert.equal(whole.files.length, 30)
})

test('walkProject:跳过 node_modules / .git / target / dist / .venv 与隐藏目录', async (t) => {
  const root = await layout(t, [
    ['src/main.js', 'x'],
    ['node_modules/left-pad/package.json', '{}'],
    ['.git/config', 'x'],
    ['target/classes/Main.class', 'x'],
    ['dist/bundle.js', 'x'],
    ['.venv/lib/site.py', 'x'],
    ['.compat/work/package.json', '{}'],
  ])
  const walked = await walkProject(root, { maxDepth: SCAN_MAX_DEPTH })
  assert.deepEqual(walked.files, ['src/main.js'])
  assert.deepEqual(walked.skipped.sort(), ['.compat', '.git', '.venv', 'dist', 'node_modules', 'target'].sort())
})

test('walkProject:不跟符号链接(环与跳出工作区都从源头断掉)', async (t) => {
  const root = await layout(t, [['real/a.txt', 'x'], ['link.txt', 'x']])
  const { symlink } = await import('node:fs/promises')
  await rm(join(root, 'link.txt'))
  try {
    await symlink(tmpdir(), join(root, 'loop'), 'dir')
  } catch {
    // Windows 未开开发者模式时建不了目录链接:用例自我降级,其余断言仍然有效
  }
  const walked = await walkProject(root, { maxDepth: SCAN_MAX_DEPTH })
  assert.deepEqual(walked.files, ['real/a.txt'])
})

test('node:package.json 每条 script 一条配置,生命周期钩子不生成', () => {
  const manifest = JSON.parse(PACKAGE_JSON)
  const list = nodeSuggestions(manifest, '.')
  assert.deepEqual(list.map((entry) => entry.id), ['npm:dev', 'npm:build', 'npm:start', 'npm:test'])
  assert.deepEqual(list[0].run, { command: 'npm', args: ['run', 'dev'] })
  assert.equal(list[0].cwd, '${workspace}')
  // 脚本名带空格也生成,id 里空格换成分隔符
  const spaced = nodeSuggestions({ scripts: { 'serve local': 'node s.js' } }, 'app')
  assert.deepEqual(spaced.map((entry) => entry.id), ['npm:app:serve-local'])
})

test('node:每个建议都能过配置校验(生成的配置必须直接可用)', () => {
  const manifest = JSON.parse(PACKAGE_JSON)
  for (const entry of nodeSuggestions(manifest, '.')) {
    const result = validateConfiguration(toConfiguration(entry))
    assert.equal(result.ok, true, `${entry.id}: ${JSON.stringify(result.error)}`)
  }
})

test('scanProject:本仓库自己 → 识别出 node 配置,且不进入依赖目录', async (t) => {
  const root = await layout(t, [
    ['package.json', PACKAGE_JSON],
    ['scripts/build.mjs', 'x'],
    ['node_modules/dep/package.json', JSON.stringify({ scripts: { hidden: 'node x.js' } })],
  ])
  const scanned = await scanProject(root)
  assert.equal(scanned.summary.node, 4)
  assert.deepEqual(scanned.suggestions.map((entry) => entry.id), ['npm:dev', 'npm:build', 'npm:start', 'npm:test'])
  // 依赖目录里的 package.json 不参与
  assert.ok(!scanned.suggestions.some((entry) => entry.name === 'hidden'))
  assert.equal(scanned.truncated, false)
})

test('scanProject:java 有主类才给运行配置,build 用 mvn compile + 声明产物', async (t) => {
  const root = await layout(t, [
    ['pom.xml', '<project><artifactId>demo</artifactId></project>'],
    ['src/main/java/com/demo/Application.java', 'class Application {}'],
  ])
  const scanned = await scanProject(root)
  assert.equal(scanned.summary.java, 1)
  const entry = scanned.suggestions.find((item) => item.kind === 'java')
  assert.equal(entry.mainClass, 'com.demo.Application')
  assert.equal(entry.build.command, 'mvn')
  assert.deepEqual(entry.build.args, ['-q', '-DskipTests', 'compile'])
  assert.deepEqual(entry.build.outputs, ['target/classes'])
  assert.equal(entry.run.command, 'java')
  assert.equal(validateConfiguration(toConfiguration(entry)).ok, true, JSON.stringify(validateConfiguration(toConfiguration(entry))))
  // 只有 pom 没有主类:不生成(起了也跑不起来)
  const bare = await layout(t, [['pom.xml', '<project/>']])
  assert.equal((await scanProject(bare)).summary.java, 0)
})

test('scanProject:gradle 工程用 gradlew classes,产物走 build/classes/java/main', async (t) => {
  const root = await layout(t, [
    ['build.gradle', 'plugins { id "java" }'],
    ['src/main/java/com/demo/Application.java', 'x'],
  ])
  const entry = (await scanProject(root)).suggestions.find((item) => item.kind === 'java')
  assert.equal(entry.build.command, 'gradlew')
  assert.deepEqual(entry.build.outputs, ['build/classes/java/main'])
})

test('scanProject:python 按 pyproject 子树里的 __main__.py 生成 python -m <mod>', async (t) => {
  const root = await layout(t, [
    ['pyproject.toml', '[project]\nname = "demo"'],
    ['demo/__main__.py', 'print(1)'],
  ])
  const scanned = await scanProject(root)
  assert.equal(scanned.summary.python, 1)
  const entry = scanned.suggestions.find((item) => item.kind === 'python')
  assert.deepEqual(entry.run, { command: 'python', args: ['-m', 'demo'] })
  assert.equal(validateConfiguration(toConfiguration(entry)).ok, true)
  // 没有 pyproject 的散脚本不产生"服务"
  const loose = await layout(t, [['loose/__main__.py', 'print(2)']])
  assert.equal((await scanProject(loose)).summary.python, 0)
})

test('scanProject:go 用 go.mod + main.go 生成 go build + 二进制运行', async (t) => {
  const root = await layout(t, [
    ['go.mod', 'module example.com/demo\n'],
    ['cmd/svc/main.go', 'package main'],
  ])
  const scanned = await scanProject(root)
  assert.equal(scanned.summary.go, 1)
  const entry = scanned.suggestions.find((item) => item.kind === 'go')
  assert.deepEqual(entry.build.args, ['build', '-o', 'demo', '.'])
  assert.deepEqual(entry.build.outputs, ['demo'])
  assert.deepEqual(entry.run, { command: './demo', args: [] })
  assert.equal(validateConfiguration(toConfiguration(entry)).ok, true)
  // 没有 main.go 的模块不生成
  const lib = await layout(t, [['go.mod', 'module example.com/lib\n'], ['lib.go', 'package lib']])
  assert.equal((await scanProject(lib)).summary.go, 0)
})

test('scanProject:cargo 与 dotnet 各生成 build + run', async (t) => {
  const root = await layout(t, [
    ['Cargo.toml', '[package]\nname = "demo-cli"\n'],
    ['src/main.rs', 'fn main() {}'],
    ['app/App.csproj', '<Project/>'],
  ])
  const scanned = await scanProject(root)
  assert.equal(scanned.summary.cargo, 1)
  assert.equal(scanned.summary.dotnet, 1)
  const cargo = scanned.suggestions.find((item) => item.kind === 'cargo')
  assert.deepEqual(cargo.build.args, ['build'])
  assert.deepEqual(cargo.run, { command: 'cargo', args: ['run'] })
  const dotnet = scanned.suggestions.find((item) => item.kind === 'dotnet')
  assert.equal(dotnet.run.command, 'dotnet')
  assert.deepEqual(dotnet.run.args, ['run', '--project', '${workspace}/app/App.csproj'])
  for (const entry of [cargo, dotnet]) {
    assert.equal(validateConfiguration(toConfiguration(entry)).ok, true, `${entry.id}: ${JSON.stringify(validateConfiguration(toConfiguration(entry)))}`)
  }
})

test('scanProject:多语言同目录互不顶掉,id 跨工程撞名时去重', async (t) => {
  const root = await layout(t, [
    ['package.json', PACKAGE_JSON],
    ['a/package.json', JSON.stringify({ scripts: { start: 'node a.js' } })],
  ])
  const scanned = await scanProject(root)
  const ids = scanned.suggestions.map((entry) => entry.id)
  assert.equal(new Set(ids).size, ids.length, JSON.stringify(ids))
  assert.ok(ids.includes('npm:start'))
  assert.ok(ids.includes('npm:a:start'))
})

test('scanProject:只读不写——扫描前后工作区文件内容与 mtime 不变', async (t) => {
  const root = await layout(t, [
    ['package.json', PACKAGE_JSON],
    ['pom.xml', '<project/>'],
  ])
  const before = await stat(join(root, 'package.json'))
  const beforeText = await readFile(join(root, 'package.json'), 'utf8')
  await scanProject(root)
  const after = await stat(join(root, 'package.json'))
  assert.equal(await readFile(join(root, 'package.json'), 'utf8'), beforeText)
  assert.equal(after.mtimeMs, before.mtimeMs)
  // 也不会顺手建 .dsh 之类的目录
  assert.deepEqual((await readdir(root)).sort(), ['package.json', 'pom.xml'])
})

test('纯函数:主类全名 / python 模块名 / go 模块 / Cargo 名字', () => {
  assert.equal(mainClassOf('src/main/java/com/demo/App.java'), 'com.demo.App')
  assert.equal(mainClassOf('module/src/main/java/com/demo/App.java'), 'com.demo.App')
  assert.equal(moduleOf('demo/__main__.py'), 'demo')
  assert.equal(moduleOf('app/src/__main__.py', 'app'), 'src')
  assert.equal(moduleOf('__main__.py'), null)
  assert.equal(nameOfGoMod('module example.com/demo/v2'), 'v2')
  assert.equal(nameOfToml('[package]\nname = "demo"\n'), 'demo')
})

test('scanProject:条目上限截断时仍给出已扫到的建议,并带 truncated 标记', async (t) => {
  const entries = [['package.json', PACKAGE_JSON]]
  for (let index = 0; index < 40; index += 1) entries.push([`bulk/f${index}.txt`, 'x'])
  const root = await layout(t, entries)
  const scanned = await scanProject(root, { maxEntries: 10 })
  assert.equal(scanned.truncated, true)
  assert.deepEqual(scanned.limits, { maxDepth: SCAN_MAX_DEPTH, maxEntries: 10 })
  assert.ok(Array.isArray(scanned.suggestions))
  // 建议条目不再带扫描注记进配置
  const converted = toConfiguration({ id: 'x', run: { command: 'node' }, scanSource: '.', kind: 'node', source: 'package.json' })
  assert.deepEqual(Object.keys(converted).sort(), ['id', 'run'])
})

test('anchorSuggestion:子目录扫描结果按工作目录表达目录,不在工作目录内则不锚', async (t) => {
  const root = await layout(t, [['proj/package.json', PACKAGE_JSON]])
  const scanned = await scanProject(join(root, 'proj'))
  // 直接在子目录上扫描:都是 ${workspace}
  assert.ok(scanned.suggestions.every((entry) => entry.cwd === '${workspace}'))
  const anchored = scanned.suggestions.map((entry) => anchorSuggestion(entry, root))
  assert.deepEqual(anchored.map((entry) => entry.cwd), ['${workspace}/proj', '${workspace}/proj', '${workspace}/proj', '${workspace}/proj'])
  // 幂等:落盘路径上会被再锚一次,前缀不能叠加
  const twice = anchored.map((entry) => anchorSuggestion(entry, root))
  assert.deepEqual(twice.map((entry) => entry.cwd), anchored.map((entry) => entry.cwd))
  // 工作目录与扫描根无关(比如扫的是别处):不锚,保持扫描根口径,由调用方判断能否落盘
  const outside = anchorSuggestion(scanned.suggestions[0], join(tmpdir(), 'rd-unrelated-workspace'))
  assert.equal(outside.cwd, '${workspace}')
  // 锚定后的条目落盘时 scanDir 注记不进配置文件
  const converted = toConfiguration(anchored[0])
  assert.equal(converted.cwd, '${workspace}/proj')
  assert.equal(validateConfigDocument({ version: '1', configurations: [converted] }).ok, true)
})
