// 项目扫描:六类工程的探测与建议配置;三条硬边界(深度 / 条目数 / 跳过目录)各有断言。
// 另外验证两条产品约束:只读不写(扫描前后工作区指纹一致)、同名不覆盖(落盘路由层)。
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  anchorSuggestion,
  goSuggestions,
  JAVA_SOURCE_SCAN_DEPTH,
  mainClassOf,
  moduleOf,
  nameOfGoMod,
  nameOfToml,
  nodeSuggestions,
  SCAN_MAX_DEPTH,
  SCAN_MAX_DIRS,
  SCAN_MAX_PROJECTS,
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

test('扫描边界:深度 / 候选工程数 / 目录数三道限制,跳过名单覆盖构建与缓存目录', () => {
  // 深度要装得下真实的多模块仓库:工程根 + 模块 + src/main/java/包名/类 = 12 段
  assert.ok(SCAN_MAX_DEPTH >= 10)
  // 配额数候选工程,不再数文件:真实工作区有几百个工程目录
  assert.ok(SCAN_MAX_PROJECTS >= 500)
  assert.ok(SCAN_MAX_DIRS > SCAN_MAX_PROJECTS)
  for (const name of [
    'node_modules', '.git', 'target', 'dist', 'build',
    '.next', '.nuxt', '.output', '.turbo', 'coverage', '.cache', '.parcel-cache',
    '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle', '.mvn',
    '.idea', '.vscode', '.history', '$RECYCLE.BIN', 'System Volume Information',
  ]) {
    assert.ok(SKIP_DIRECTORIES.includes(name), `${name} 必须在跳过名单里`)
  }
  // 业务名字不是噪声:assets / data / docs 里可能真有工程
  for (const name of ['assets', 'data', 'docs', 'src', 'public']) {
    assert.ok(!SKIP_DIRECTORIES.includes(name), `${name} 不该被跳过`)
  }
})

// 一个"字母序靠前但全是噪声文件"的目录:修复前它会把预算烧光
async function noisyProject(t, prefix, fileCount) {
  const entries = [[`${prefix}/package.json`, JSON.stringify({ scripts: { start: 'node index.js' } })]]
  for (let index = 0; index < fileCount; index += 1) entries.push([`${prefix}/build/tts/${index}.wav`, 'x'])
  return entries
}

test('配额语义:噪声文件不消耗工程配额,排在后面的工程照样扫到', async (t) => {
  const entries = [
    ...await noisyProject(t, 'a-noisy', 60),
    ['zz-go/go.mod', 'module example.com/zz\n'],
    ['zz-go/main.go', 'package main'],
    ['zm-java/pom.xml', BOOT_POM],
    ['zm-java/src/main/java/com/demo/Application.java', 'class Application {}'],
  ]
  for (let index = 0; index < 40; index += 1) entries.push([`a-noisy/assets/${index}.wav`, 'x'])
  const root = await layout(t, entries)
  // 只给 3 个工程配额:三个工程刚好都在预算内,噪声文件一个都不计数
  const scanned = await scanProject(root, { maxProjects: 3 })
  assert.equal(scanned.truncated, false, JSON.stringify([scanned.projects, scanned.limits, scanned.skipped]))
  assert.deepEqual(Object.keys(scanned.summary).filter((kind) => scanned.summary[kind] > 0).sort(), ['go', 'java', 'node'])
  assert.equal(scanned.summary.go, 1)
  assert.equal(scanned.summary.java, 1)
  assert.equal(scanned.summary.node, 1)
  // 候选工程目录被如实列出(src/main/java 只是源码根,不是工程)
  assert.deepEqual(scanned.projects.sort(), ['a-noisy', 'zm-java', 'zz-go'])
})

test('配额语义:超出候选工程数才截断,截断前的工程照常产出', async (t) => {
  const entries = []
  for (const name of ['a', 'b', 'c', 'd']) entries.push([`${name}/package.json`, JSON.stringify({ scripts: { start: 'node x.js' } })])
  const root = await layout(t, entries)
  const capped = await scanProject(root, { maxProjects: 2 })
  assert.equal(capped.truncated, true)
  assert.deepEqual(capped.projects, ['a', 'b'])
  assert.equal(capped.summary.node, 2)
  const whole = await scanProject(root, { maxProjects: 10 })
  assert.equal(whole.truncated, false)
  assert.deepEqual(whole.projects, ['a', 'b', 'c', 'd'])
})

test('配额语义:跳过目录里的工程不算漏,不置 truncated', async (t) => {
  const root = await layout(t, [
    ['app/package.json', JSON.stringify({ scripts: { start: 'node x.js' } })],
    ['app/node_modules/dep/package.json', '{}'],
    ['app/dist/build/package.json', '{}'],
    ['app/.next/package.json', '{}'],
    ['app/coverage/package.json', '{}'],
  ])
  const scanned = await scanProject(root, { maxProjects: 1 })
  assert.equal(scanned.truncated, false)
  assert.deepEqual(scanned.projects, ['app'])
  assert.deepEqual(scanned.skipped, ['app/.next', 'app/coverage', 'app/dist', 'app/node_modules'])
})

test('配额语义:目录数兜底生效时如实上报截断', async (t) => {
  const entries = [['a/package.json', JSON.stringify({ scripts: { start: 'node x.js' } })]]
  for (let index = 0; index < 12; index += 1) entries.push([`a/d${index}/keep.txt`, 'x'])
  const root = await layout(t, entries)
  const capped = await walkProject(root, { maxDirs: 3 })
  assert.equal(capped.truncated, true)
  assert.ok(capped.dirs <= 3)
  const whole = await walkProject(root, { maxDirs: 100 })
  assert.equal(whole.truncated, false)
  assert.equal(whole.dirs, 13)
})

test('跳过名单:构建与缓存目录整支不进入,业务目录照常进入', async (t) => {
  const skippedNames = ['build', 'dist', 'target', '.next', '.nuxt', 'coverage', '.cache', '.turbo', '__pycache__', '.gradle', '.idea', '.vscode']
  const entries = [['src/package.json', JSON.stringify({ scripts: { start: 'node x.js' } })]]
  for (const name of skippedNames) entries.push([`src/${name}/package.json`, '{}'])
  for (const name of ['assets', 'data', 'docs']) entries.push([`src/${name}/package.json`, '{}'])
  const root = await layout(t, entries)
  const walked = await walkProject(root)
  assert.deepEqual(
    walked.projects.sort(),
    ['src', 'src/assets', 'src/data', 'src/docs'],
    JSON.stringify(walked.skipped),
  )
  for (const name of skippedNames) assert.ok(walked.skipped.includes(`src/${name}`), `${name} 应被跳过`)
})

test('只测 manifest 与入口文件:不收集全部文件', async (t) => {
  const entries = [['app/package.json', JSON.stringify({ scripts: { start: 'node x.js' } })]]
  for (let index = 0; index < 50; index += 1) entries.push([`app/src/file${index}.ts`, 'x'])
  entries.push(['app/src/index.html', 'x'], ['app/logo.png', 'x'])
  const root = await layout(t, entries)
  const walked = await walkProject(root)
  assert.deepEqual(walked.files, ['app/package.json'])
  // 各类探测文件名都要被收进来
  const full = await layout(t, [
    ['j/pom.xml', '<project/>'],
    ['j/src/main/java/com/demo/Application.java', 'x'],
    ['g/go.mod', 'module demo\n'],
    ['g/main.go', 'package main'],
    ['p/pyproject.toml', '[project]'],
    ['p/__main__.py', 'print(1)'],
    ['c/Cargo.toml', '[package]'],
    ['n/App.csproj', '<Project/>'],
    ['d/build.gradle', ''],
  ])
  const kinds = (await walkProject(full)).files.map((file) => file.split('/').pop()).sort()
  for (const name of ['pom.xml', 'Application.java', 'go.mod', 'main.go', 'pyproject.toml', '__main__.py', 'Cargo.toml', 'App.csproj', 'build.gradle']) {
    assert.ok(kinds.includes(name), `${name} 必须在收集名单里`)
  }
})

test('walkProject:深度硬上限生效,超过的目录整支不进入', async (t) => {
  // 深度用清单文件度量:只有本目录有探测文件名,该目录才算候选工程
  const root = await layout(t, [
    ['d1/d2/d3/package.json', '{}'],
    ['d1/d2/d3/d4/d5/package.json', '{}'],
  ])
  const shallow = await walkProject(root, { maxDepth: 1 })
  assert.deepEqual(shallow.files, [])
  const capped = await walkProject(root, { maxDepth: 3 })
  assert.deepEqual(capped.files, ['d1/d2/d3/package.json'])
  // 默认边界(SCAN_MAX_DEPTH)下 Java 入口类能命中:工程根 + 模块 + 6 段在边界内
  const java = await layout(t, [
    ['pom.xml', '<project/>'],
    ['src/main/java/com/demo/Application.java', 'x'],
  ])
  const walked = await walkProject(java)
  assert.ok(walked.files.includes('src/main/java/com/demo/Application.java'), JSON.stringify(walked))
  // 更深的目录(超过默认边界)不再进入
  assert.ok(walked.reachedDepth <= SCAN_MAX_DEPTH)
})

test('walkProject:候选工程下限与文件数无关,一批文件不会截断', async (t) => {
  // 修复前的回归场景:一个目录里几十个文件就能把预算烧光,后面的目录一个都进不去
  const entries = []
  for (let index = 0; index < 30; index += 1) entries.push([`bulk/f${String(index).padStart(3, '0')}.wav`, 'x'])
  entries.push(['later/package.json', '{}'])
  const root = await layout(t, entries)
  const walked = await walkProject(root)
  assert.equal(walked.truncated, false)
  assert.deepEqual(walked.files, ['later/package.json'])
  assert.deepEqual(walked.projects, ['later'])
})

test('walkProject:跳过 node_modules / .git / target / dist / .venv 与隐藏目录', async (t) => {
  const root = await layout(t, [
    ['src/package.json', '{}'],
    ['node_modules/left-pad/package.json', '{}'],
    ['.git/config', 'x'],
    ['target/classes/Main.class', 'x'],
    ['dist/bundle.js', 'x'],
    ['.venv/lib/site.py', 'x'],
    ['.compat/work/package.json', '{}'],
  ])
  const walked = await walkProject(root, { maxDepth: SCAN_MAX_DEPTH })
  assert.deepEqual(walked.files, ['src/package.json'])
  assert.deepEqual(walked.skipped.sort(), ['.compat', '.git', '.venv', 'dist', 'node_modules', 'target'].sort())
})

test('walkProject:不跟符号链接(环与跳出工作区都从源头断掉)', async (t) => {
  const root = await layout(t, [['real/package.json', '{}'], ['link.txt', 'x']])
  const { symlink } = await import('node:fs/promises')
  await rm(join(root, 'link.txt'))
  try {
    await symlink(tmpdir(), join(root, 'loop'), 'dir')
  } catch {
    // Windows 未开开发者模式时建不了目录链接:用例自我降级,其余断言仍然有效
  }
  const walked = await walkProject(root, { maxDepth: SCAN_MAX_DEPTH })
  assert.deepEqual(walked.files, ['real/package.json'])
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

// 落盘只保留登记过的字段, 漏登记就会把调用方给的值静默丢掉
test('toConfiguration:保留运行环境与实例上限', () => {
  const out = toConfiguration({
    id: 'x', name: 'n',
    run: { shellCommand: 'echo hi' },
    environment: { kind: 'wslc', image: 'node:22-alpine' },
    instanceLimit: 3,
  })
  assert.deepEqual(out.environment, { kind: 'wslc', image: 'node:22-alpine' })
  assert.equal(out.instanceLimit, 3)
})

test('toConfiguration:未给的字段不凭空写入', () => {
  const out = toConfiguration({ id: 'y', name: 'm', run: { shellCommand: 'echo' } })
  assert.equal('instanceLimit' in out, false)
  assert.equal('environment' in out, false)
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

// 可启动的 maven 工程:spring-boot 插件是"这个工程能起服务"的声明式证据
const BOOT_POM = '<project><build><plugins><plugin>'
  + '<groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId>'
  + '</plugin></plugins></build></project>'
// gradle 的可启动声明:application 插件与 spring-boot 插件同时在场才是一次可启动装配
const BOOT_GRADLE = 'plugins {\n id "java"\n id "application"\n id "org.springframework.boot" version "3.2.0"\n}\n'

test('scanProject:java 只认 spring-boot 声明的工程,一个入口类一条配置', async (t) => {
  const root = await layout(t, [
    ['pom.xml', BOOT_POM],
    ['src/main/java/com/demo/Application.java', 'class Application {}'],
  ])
  const scanned = await scanProject(root)
  assert.equal(scanned.summary.java, 1, JSON.stringify([scanned.suggestions.length, scanned.__sug]))
  const entry = scanned.suggestions.find((item) => item.kind === 'java')
  assert.equal(entry.mainClass, 'com.demo.Application')
  assert.equal(entry.cwd, '${workspace}')
  assert.equal(entry.build.command, 'mvn')
  assert.deepEqual(entry.build.args, ['-q', '-DskipTests', 'compile'])
  assert.deepEqual(entry.build.outputs, ['target/classes'])
  assert.equal(entry.run.command, 'java')
  assert.ok(entry.run.args.includes('com.demo.Application'))
  assert.equal(validateConfiguration(toConfiguration(entry)).ok, true, JSON.stringify(validateConfiguration(toConfiguration(entry))))
  // 没有 spring-boot 声明:普通 java 库里的 xxxApplication 不是服务,不生成
  const plain = await layout(t, [
    ['pom.xml', '<project><artifactId>demo</artifactId></project>'],
    ['src/main/java/com/demo/Application.java', 'class Application {}'],
  ])
  const plainScanned = await scanProject(plain)
  assert.equal(plainScanned.summary.java, 0)
  assert.deepEqual(plainScanned.unresolved, [])
  // 有声明但没有入口类:不生成(起了也跑不起来)
  const bare = await layout(t, [['pom.xml', BOOT_POM]])
  assert.equal((await scanProject(bare)).summary.java, 0)
})

test('scanProject:java 多模块 — 每个入口类一条,构建 -f 指向所属模块,类路径是工程根的产物', async (t) => {
  const root = await layout(t, [
    // 真实的 Spring Boot monorepo:聚合 pom 只有 <modules>,插件声明在模块自己身上
    ['pom.xml', '<project><modules><module>a-biz</module><module>b-biz</module></modules></project>'],
    ['a-biz/pom.xml', BOOT_POM],
    ['b-biz/pom.xml', BOOT_POM],
    ['a-biz/src/main/java/com/demo/a/AApplication.java', 'x'],
    ['b-biz/src/main/java/com/demo/b/BApplication.java', 'x'],
  ])
  const scanned = await scanProject(root)
  assert.equal(scanned.summary.java, 2, JSON.stringify(scanned.suggestions))
  const list = scanned.suggestions.filter((item) => item.kind === 'java')
  assert.deepEqual(list.map((item) => item.mainClass), ['com.demo.a.AApplication', 'com.demo.b.BApplication'])
  // 构建与运行都在工程根:repackage 的产物在根的 target/classes
  for (const entry of list) {
    assert.equal(entry.cwd, '${workspace}')
    assert.deepEqual(entry.build.outputs, ['target/classes'])
    assert.ok(entry.run.args.includes('${workspace}/target/classes'))
  }
  assert.deepEqual(list[0].build.args, ['-q', '-f', '${workspace}/a-biz/pom.xml', '-DskipTests', 'compile'])
  assert.deepEqual(list[1].build.args, ['-q', '-f', '${workspace}/b-biz/pom.xml', '-DskipTests', 'compile'])
  for (const entry of list) assert.equal(validateConfiguration(toConfiguration(entry)).ok, true)
})

test('scanProject:java 多模块 — 声明链对不上的模块改由工程根兜底,不把整个工程判死', async (t) => {
  // 聚合 pom 声明的模块目录在磁盘上换了名字:这一个模块的声明推不出,退回工程根的坐标系
  const root = await layout(t, [
    ['pom.xml', `<project><modules><module>old-name</module></modules>${BOOT_POM}</project>`],
    ['new-name/pom.xml', '<project/>'],
    ['new-name/src/main/java/com/demo/Application.java', 'x'],
  ])
  const scanned = await scanProject(root)
  assert.equal(scanned.summary.java, 1)
  // 失配的模块不冒充独立服务:构建退回工程根
  const entry = scanned.suggestions.find((item) => item.kind === 'java')
  assert.equal(entry.cwd, '${workspace}')
  assert.deepEqual(entry.build.args, ['-q', '-DskipTests', 'compile'])
})

test('scanProject:java 声明链整条失效时只认独立服务类名', async (t) => {
  // 启动器基类 / 组合注解只是类名带 Application,不是可启动服务
  const root = await layout(t, [
    ['pom.xml', `<project><modules><module>gone</module></modules>${BOOT_POM}</project>`],
    ['svc/src/main/java/com/demo/SvcApplication.java', 'x'],
    ['svc/src/main/java/com/demo/SvcSpringApplication.java', 'x'],
    ['svc/src/main/java/com/demo/BootApplication.java', 'x'],
  ])
  const scanned = await scanProject(root)
  // 声明与磁盘对不上:声明链失效,只认独立的 SvcApplication
  assert.deepEqual(scanned.suggestions.filter((item) => item.kind === 'java').map((item) => item.mainClass), ['com.demo.SvcApplication'])
})

test('scanProject:java 组合注解与抽象基类按源码声明排除', async (t) => {
  // 真实的类名陷阱:名字以 Application 结尾,但一个是 @interface 组合注解(启动器基类的替代),
  // 一个是 abstract 启动器基类。两者都不能 java -cp 起来,不能当成服务
  const root = await layout(t, [
    ['pom.xml', BOOT_POM],
    ['src/main/java/com/demo/AppAnnotationApplication.java', '@Target(TYPE)\npublic @interface AppAnnotationApplication {}'],
    ['src/main/java/com/demo/AppBaseApplication.java', 'public abstract class AppBaseApplication { static void run() {} }'],
    ['src/main/java/com/demo/RealApplication.java', '@SpringBootApplication\npublic class RealApplication { public static void main(String[] a) {} }'],
  ])
  const scanned = await scanProject(root)
  assert.deepEqual(
    scanned.suggestions.filter((item) => item.kind === 'java').map((item) => item.mainClass),
    ['com.demo.RealApplication'],
  )
})

test('scanProject:java 模块目录改名但其余模块正常时只影响那一条', async (t) => {
  const root = await layout(t, [
    ['pom.xml', `<project><modules><module>ok-biz</module><module>gone</module><module>cc</module></modules>${BOOT_POM}</project>`],
    ['ok-biz/pom.xml', '<project/>'],
    ['ok-biz/src/main/java/com/demo/ok/OkApplication.java', 'x'],
    ['cc/pom.xml', '<project/>'],
    ['cc/src/main/java/com/demo/cc/CcApplication.java', 'x'],
    ['cc/cc-biz/pom.xml', '<project/>'],
    ['cc/cc-biz/src/main/java/com/demo/cc/biz/CcBizApplication.java', 'x'],
  ])
  const scanned = await scanProject(root)
  // cc/cc-biz 被声明成 cc、cc 又是根的子模块:整条链对得上;gone 那一支退回工程根
  assert.equal(scanned.summary.java, 3, JSON.stringify(scanned.suggestions.map((item) => item.mainClass)))
  const biz = scanned.suggestions.filter((item) => item.mainClass.startsWith('com.demo.cc.biz'))
  assert.deepEqual(biz.map((item) => item.cwd), ['${workspace}'])
})

test('scanProject:gradle 工程用 gradlew classes,产物走 build/classes/java/main', async (t) => {
  const root = await layout(t, [
    ['build.gradle', BOOT_GRADLE],
    ['src/main/java/com/demo/Application.java', 'x'],
  ])
  const entry = (await scanProject(root)).suggestions.find((item) => item.kind === 'java')
  assert.equal(entry.build.command, 'gradlew')
  assert.deepEqual(entry.build.args, ['classes'])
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
  // 产物名与启动路径跟随平台:Windows 上 go build 自己补 .exe,建议出来的必须是同一个文件
  const exe = process.platform === 'win32' ? 'demo.exe' : 'demo'
  assert.deepEqual(entry.build.args, ['build', '-o', exe, '.'])
  assert.deepEqual(entry.build.outputs, [exe])
  assert.deepEqual(entry.run, { command: process.platform === 'win32' ? exe : './demo', args: [] })
  assert.equal(validateConfiguration(toConfiguration(entry)).ok, true)
  // 没有 main.go 的模块不生成
  const lib = await layout(t, [['go.mod', 'module example.com/lib\n'], ['lib.go', 'package lib']])
  assert.equal((await scanProject(lib)).summary.go, 0)
})

test('goSuggestions:产物名与启动路径按平台给,Windows 补 .exe 且不带 ./ 前缀', () => {
  const [win] = goSuggestions({ directory: 'svc', module: 'demo' }, 'win32')
  assert.deepEqual(win.build.outputs, ['demo.exe'])
  assert.deepEqual(win.build.args, ['build', '-o', 'demo.exe', '.'])
  assert.equal(win.run.command, 'demo.exe')
  const [nix] = goSuggestions({ directory: 'svc', module: 'demo' }, 'linux')
  assert.deepEqual(nix.build.outputs, ['demo'])
  assert.equal(nix.run.command, './demo')
  assert.equal(validateConfiguration(toConfiguration(win)).ok, true)
  assert.equal(validateConfiguration(toConfiguration(nix)).ok, true)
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
  for (let index = 0; index < 40; index += 1) entries.push([`p${index}/package.json`, JSON.stringify({ scripts: { start: 'node x.js' } })])
  const root = await layout(t, entries)
  // 候选工程上限按目录计:根 + 40 个子目录,配额 10 时截断,且已扫到的工程照常产出
  const scanned = await scanProject(root, { maxProjects: 10 })
  assert.equal(scanned.truncated, true)
  assert.equal(scanned.summary.node, 10)
  assert.deepEqual(scanned.limits, { maxDepth: SCAN_MAX_DEPTH, maxProjects: 10, maxDirs: SCAN_MAX_DIRS })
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
