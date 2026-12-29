import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  annotateSuggestions,
  MAX_MANIFEST_BYTES,
  scanProject,
  SCAN_MAX_DEPTH,
  SCAN_MAX_DIRS,
  SCAN_MAX_PROJECTS,
  SCAN_MAX_SUGGESTIONS,
  SCAN_PROGRESS_INTERVAL_MS,
} from '../src/lib/project-scan.mjs'
import { scanSdkFields } from '../src/model/sdk-profile.js'

const JAVA_MAIN_SCAN_DEPTH = 16
const JAVA_MAIN_SCAN_FILES = 2000
const JAVA_MAIN_SCAN_DIRS = 1000
const JAVA_MAIN_SCAN_BYTES = 1024 * 1024
const JAVA_MAIN_SCAN_READ_BYTES = 32 * 1024 * 1024
const JAVA_LIBRARY_MODULE_FILES = 1786
const DOTNET_IMPORT_SCAN_DEPTH = 8
const DOTNET_IMPORT_SCAN_FILES = 200
const DOTNET_IMPORT_SCAN_READS = 160
const DOTNET_IMPORT_SCAN_DIRS = 128
const MAVEN_PARENT_MAX_DEPTH = 8
const ELIXIR_ENDPOINT_SCAN_FILES = 500
const ELIXIR_ENDPOINT_SCAN_DEPTH = 6
const SCAN_READ_CONCURRENCY = 16

async function workspace(t, files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-project-scan-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, ...rel.split('/'))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  return root
}

function mavenParentChainFiles(prefix, { rootBody = '', leafBody = '' } = {}) {
  const files = {}
  const chainLength = MAVEN_PARENT_MAX_DEPTH + 2
  for (let index = 0; index < chainLength; index += 1) {
    const parent = index < chainLength - 1
      ? `<parent><relativePath>../d${index + 1}/pom.xml</relativePath></parent>`
      : ''
    const leaf = index === chainLength - 1 ? leafBody : ''
    const root = index === 0 ? rootBody : ''
    files[`${prefix}/d${index}/pom.xml`] = `<project>${parent}${leaf}${root}</project>`
  }
  return files
}

function assertProjection(result) {
  assert.equal(result.ok, true)
  assert.deepEqual(Object.keys(result.diagnostics).sort(), [
    'incompleteEntryProbes',
    'oversizedManifests',
    'unreadableDirs',
    'unreadableManifests',
  ])
  for (const count of Object.values(result.diagnostics)) {
    assert.ok(Number.isInteger(count) && count >= 0)
  }
  const keys = new Set()
  const summary = {}
  for (const suggestion of result.suggestions) {
    assert.equal(keys.has(suggestion.key), false, `重复 key: ${suggestion.key}`)
    keys.add(suggestion.key)
    assert.ok(suggestion.key.startsWith(`${suggestion.kind}:`))
    assert.ok(result.workspace.length > 0)
    assert.ok(
      suggestion.options.cwd === null
        || (typeof suggestion.options.cwd === 'string'
          && suggestion.options.cwd.startsWith('${workspaceFolder}/')),
      `cwd 不是工作区投影: ${suggestion.options.cwd}`,
    )
    assert.deepEqual(suggestion.options.env, {})
    assert.ok(suggestion.source !== '' && !suggestion.source.startsWith('/'))
    assert.equal(suggestion.source.includes('\\'), false)
    assert.ok(Array.isArray(suggestion.args))
    assert.equal(typeof suggestion.command, 'string')
    assert.equal(typeof suggestion.label, 'string')
    assert.equal(scanSdkFields({}, suggestion).sdkProfileId, suggestion.kind, suggestion.label)
    summary[suggestion.kind] = (summary[suggestion.kind] ?? 0) + 1
  }
  assert.deepEqual(result.summary, summary)
}

async function scanOk(root, options) {
  const result = await scanProject(root, options)
  assertProjection(result)
  return result
}

const byKey = (suggestions) => new Map(suggestions.map((item) => [item.key, item]))

test('导出有界扫描常量', () => {
  for (const value of [SCAN_MAX_DEPTH, SCAN_MAX_PROJECTS, SCAN_MAX_SUGGESTIONS, SCAN_MAX_DIRS, MAX_MANIFEST_BYTES]) {
    assert.ok(Number.isInteger(value) && value > 0)
  }
  assert.deepEqual(
    [SCAN_MAX_DEPTH, SCAN_MAX_PROJECTS, SCAN_MAX_SUGGESTIONS, SCAN_MAX_DIRS],
    [32, 5000, 5000, 50000],
  )
  assert.equal(SCAN_PROGRESS_INTERVAL_MS, 1000)
})

test('scanProject 进度回调: 初始值、目录字段、多次上报与结果一致', async (t) => {
  const root = await workspace(t, {
    'package.json': JSON.stringify({ scripts: { root: 'node root.js' } }),
    'alpha/package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
    'alpha/nested/package.json': JSON.stringify({ scripts: { build: 'vite build' } }),
    'beta/package.json': JSON.stringify({ scripts: { test: 'node test.js' } }),
  })
  const baseline = await scanOk(root)
  const reports = []
  const result = await scanOk(root, {
    progressIntervalMs: 0,
    onProgress: (progress) => reports.push(progress),
  })
  assert.deepEqual(result, baseline)
  assert.ok(reports.length > 1)
  const [initial] = reports
  assert.deepEqual(Object.keys(initial).sort(), ['dir', 'discovered', 'elapsedMs', 'scannedDirs'])
  assert.equal(initial.dir, '')
  assert.equal(initial.scannedDirs, 0)
  assert.equal(initial.discovered, 0)
  assert.ok(Number.isInteger(initial.elapsedMs) && initial.elapsedMs >= 0)
  for (const progress of reports) {
    assert.deepEqual(Object.keys(progress).sort(), ['dir', 'discovered', 'elapsedMs', 'scannedDirs'])
    assert.equal(progress.dir.includes('\\'), false)
    assert.equal(progress.dir.startsWith('/'), false)
    assert.ok(Number.isInteger(progress.scannedDirs) && progress.scannedDirs >= 0)
    assert.ok(Number.isInteger(progress.discovered) && progress.discovered >= 0)
    assert.ok(Number.isInteger(progress.elapsedMs) && progress.elapsedMs >= 0)
  }
  for (let index = 1; index < reports.length; index += 1) {
    assert.ok(reports[index].elapsedMs >= reports[index - 1].elapsedMs)
    assert.ok(reports[index].discovered >= reports[index - 1].discovered)
  }
  const firstByDir = new Map()
  for (const progress of reports) {
    if (!firstByDir.has(progress.dir)) firstByDir.set(progress.dir, progress)
  }
  assert.equal(firstByDir.get('').scannedDirs, 0)
  assert.equal(firstByDir.get('alpha').scannedDirs, 1)
  assert.equal(firstByDir.get('beta').scannedDirs, 2)
  assert.equal(firstByDir.get('alpha/nested').scannedDirs, 3)
  assert.equal(firstByDir.get('').discovered, 0)
  assert.equal(firstByDir.get('alpha').discovered, 1)
  assert.equal(firstByDir.get('beta').discovered, 2)
  assert.equal(firstByDir.get('alpha/nested').discovered, 3)
  assert.ok(reports.filter((progress) => progress.dir === '').length > 1)
  assert.ok(reports.some((progress) => progress.dir === 'alpha/nested' && progress.discovered === 4))
})

test('scanProject 进度回调按 progressIntervalMs 节流首报', async (t) => {
  const root = await workspace(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
    'alpha/package.json': JSON.stringify({ scripts: { build: 'vite build' } }),
  })
  const reports = []
  await scanOk(root, {
    progressIntervalMs: 60000,
    onProgress: (progress) => reports.push(progress),
  })
  assert.equal(reports.length, 1)
  assert.equal(reports[0].dir, '')
  assert.equal(reports[0].scannedDirs, 0)
  assert.equal(reports[0].discovered, 0)
  assert.ok(Number.isInteger(reports[0].elapsedMs) && reports[0].elapsedMs >= 0)
})

test('scanProject 进度回调抛错被吞掉且不影响结果', async (t) => {
  const root = await workspace(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
    'alpha/package.json': JSON.stringify({ scripts: { build: 'vite build' } }),
  })
  const baseline = await scanOk(root)
  let calls = 0
  const result = await scanOk(root, {
    progressIntervalMs: 0,
    onProgress: () => {
      calls += 1
      throw new Error('progress failure')
    },
  })
  assert.ok(calls > 0)
  assert.deepEqual(result, baseline)
})

test('Node.js 多脚本、生命周期过滤与包管理器推断', async (t) => {
  const root = await workspace(t, {
    'package.json': JSON.stringify({
      scripts: {
        dev: 'vite',
        build: 'vite build',
        test: 'node --test',
        pretest: 'echo pretest',
        posttest: 'echo posttest',
        preview: 'vite preview',
        preinstall: 'echo pre',
        postinstall: 'echo post',
        install: 'echo install',
        prepare: 'echo prepare',
      },
    }),
    'yarn.lock': '',
    'apps/web/package.json': JSON.stringify({ scripts: { start: 'vite' } }),
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { node: 5 })
  assert.deepEqual(
    result.suggestions.map((item) => [item.command, item.args, item.options.cwd]).sort(),
    [
      ['yarn', ['run', 'dev'], null],
      ['yarn', ['run', 'build'], null],
      ['yarn', ['run', 'test'], null],
      ['yarn', ['run', 'preview'], null],
      ['yarn', ['run', 'start'], '${workspaceFolder}/apps/web'],
    ].sort(),
  )

  const declared = await workspace(t, {
    'package.json': JSON.stringify({
      packageManager: 'pnpm@9.0.0',
      scripts: { dev: 'vite' },
    }),
    'package-lock.json': '{}',
  })
  const declaredResult = await scanOk(declared)
  assert.equal(declaredResult.suggestions.length, 1)
  assert.equal(declaredResult.suggestions[0].command, 'pnpm')
  assert.deepEqual(declaredResult.suggestions[0].args, ['run', 'dev'])
  assert.equal(declaredResult.suggestions[0].options.cwd, null)
  assert.equal(declaredResult.suggestions[0].source, 'package.json')
})

test('Deno JSONC tasks', async (t) => {
  const root = await workspace(t, {
    'deno.jsonc': `{
      // 任务
      "tasks": {
        "start": "deno run main.ts",
        "check": "deno check .",
      },
    }`,
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { deno: 2 })
  assert.deepEqual(
    result.suggestions.map((item) => [item.command, item.args]),
    [
      ['deno', ['task', 'start']],
      ['deno', ['task', 'check']],
    ],
  )
})

test('Python 包入口、根入口、src 布局与 Django', async (t) => {
  const root = await workspace(t, {
    'pyapp/pyproject.toml': '[project]\nname = "pyapp"\n',
    'pyapp/__main__.py': '',
    'pyapp/app/__main__.py': '',
    'pyapp/manage.py': 'from django.core.management import execute_from_command_line\n',
    'notdjango/manage.py': 'import argparse\n',
    'srcpkg/requirements.txt': '',
    'srcpkg/src/tool/__main__.py': '',
    'bare/main.py': 'print("单文件不扫描")',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { python: 4 })
  const invocations = result.suggestions
    .map((item) => `${item.args.join(' ')} @ ${item.options.cwd}`)
    .sort()
  assert.deepEqual(invocations, [
    '-m app @ ${workspaceFolder}/pyapp',
    '-m tool @ ${workspaceFolder}/srcpkg/src',
    '__main__.py @ ${workspaceFolder}/pyapp',
    'manage.py runserver @ ${workspaceFolder}/pyapp',
  ].sort())
})

test('Python 以最近的工程根生成模块入口', async (t) => {
  const root = await workspace(t, {
    'outer/pyproject.toml': '',
    'outer/__main__.py': '',
    'outer/pkg/__main__.py': '',
    'outer/inner/pyproject.toml': '',
    'outer/inner/__main__.py': '',
    'outer/inner/lib/__main__.py': '',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { python: 4 })
  assert.deepEqual(
    result.suggestions
      .map((item) => `${item.args.join(' ')} @ ${item.options.cwd}`)
      .sort(),
    [
      '-m lib @ ${workspaceFolder}/outer/inner',
      '-m pkg @ ${workspaceFolder}/outer',
      '__main__.py @ ${workspaceFolder}/outer',
      '__main__.py @ ${workspaceFolder}/outer/inner',
    ].sort(),
  )
})

test('Python 根继承不扫描虚拟环境与依赖目录', async (t) => {
  const root = await workspace(t, {
    'requirements.txt': '',
    'pkg/__main__.py': '',
    'env/pyvenv.cfg': 'home = /usr/bin/python3\n',
    'env/lib/python3.12/site-packages/third/__main__.py': '',
    'site-packages/other/__main__.py': '',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { python: 1 })
  assert.deepEqual(
    result.suggestions.map((item) => [item.args, item.options.cwd]),
    [[['-m', 'pkg'], null]],
  )
})

test('Python 声明入口点、setup.cfg 与 Pipfile 标记', async (t) => {
  const root = await workspace(t, {
    'declared/pyproject.toml': `[project]
name = "demo"
[project.scripts]
demo = "demo.cli:main"
nested = "demo.cli:Runner.run"
broken = "not-a-ref"
`,
    'declared/setup.py': `from setuptools import setup
setup(entry_points={'console_scripts': [
    'legacy=demo.cli:main',
]})
`,
    'declared/setup.cfg': `[options.entry_points]
console_scripts =
    configured = demo.cli:main
gui_scripts =
    ignored = demo.gui:main
`,
    'broken/setup.py': `setup(entry_points={'console_scripts': [unterminated`,
    'broken/setup.cfg': `[options.entry_points]
console_scripts =
    = broken
`,
    'pipfile-app/Pipfile': '[packages]\n',
    'pipfile-app/pkg/__main__.py': '',
    'setupcfg-app/setup.cfg': '[metadata]\nname = demo\n',
    'setupcfg-app/pkg/__main__.py': '',
    'poetry-app/pyproject.toml': `[tool.poetry]
name = "poetry-demo"
[tool.poetry.scripts]
poem = "poetry_demo.cli:main"
`,
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { python: 7 })
  const entries = new Map(
    result.suggestions
      .filter((item) => item.args[0] === '-c')
      .map((item) => [item.key.slice(0, item.key.lastIndexOf(':')), item]),
  )
  assert.equal(entries.size, 5)
  const demo = entries.get('python:declared/pyproject.toml:entry:demo')
  assert.deepEqual(demo.args, ['-c', 'from demo.cli import main; main()'])
  assert.equal(demo.source, 'declared/pyproject.toml')
  assert.equal(demo.label, 'Python: console script demo (declared)')
  assert.deepEqual(
    entries.get('python:declared/pyproject.toml:entry:nested').args,
    ['-c', 'from demo.cli import Runner; Runner.run()'],
  )
  assert.equal(entries.has('python:declared/setup.py:entry:legacy'), true)
  assert.equal(entries.has('python:declared/setup.cfg:entry:configured'), true)
  assert.equal(entries.has('python:declared/pyproject.toml:entry:broken'), false)
  assert.equal(entries.has('python:declared/setup.cfg:entry:ignored'), false)
  const poem = entries.get('python:poetry-app/pyproject.toml:entry:poem')
  assert.deepEqual(poem.args, ['-c', 'from poetry_demo.cli import main; main()'])
  assert.equal(poem.source, 'poetry-app/pyproject.toml')
  const modules = result.suggestions.filter((item) => item.args[0] === '-m')
  assert.deepEqual(
    modules.map((item) => [item.args, item.options.cwd]).sort(),
    [
      [['-m', 'pkg'], '${workspaceFolder}/pipfile-app'],
      [['-m', 'pkg'], '${workspaceFolder}/setupcfg-app'],
    ].sort(),
  )
})

test('Go 多入口、嵌套模块归属与 ignore 工具文件', async (t) => {
  const root = await workspace(t, {
    'go.mod': 'module example.com/app\n\ngo 1.22\n',
    'main.go': 'package main\nfunc main() {}\n',
    'cmd/api/main.go': 'package main\nfunc main() {}\n',
    'cmd/entry/entry.go': 'package main\nfunc main() {}\n',
    'cmd/testonly/main_test.go': 'package main\nfunc TestMain() {}\n',
    'cmd/tool/tool.go': '//go:build ignore\n\npackage main\nfunc main() {}\n',
    'cmd/legacy/legacy.go': '// +build ignore\n\npackage main\nfunc main() {}\n',
    'cmd/worker/main.go': 'package main\nfunc main() {}\n',
    'notmain/main.go': 'package notmain\nfunc f() {}\n',
    'lib/tool.go': 'package lib\n',
    'nested/go.mod': 'module example.com/nested\n\ngo 1.22\n',
    'nested/main.go': 'package main\nfunc main() {}\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { go: 5 })
  assert.deepEqual(
    result.suggestions.map((item) => item.options.cwd).sort(),
    [
      null,
      '${workspaceFolder}/cmd/api',
      '${workspaceFolder}/cmd/entry',
      '${workspaceFolder}/cmd/worker',
      '${workspaceFolder}/nested',
    ].sort(),
  )
  for (const suggestion of result.suggestions) {
    assert.equal(suggestion.command, 'go')
    assert.deepEqual(suggestion.args, ['run', '.'])
  }
  const entry = result.suggestions.find(
    (item) => item.options.cwd === '${workspaceFolder}/cmd/entry',
  )
  assert.equal(entry.source, 'cmd/entry/entry.go')
})

test('Rust 根二进制与 src/bin 入口', async (t) => {
  const root = await workspace(t, {
    'crate/Cargo.toml': '[package]\nname = "crate"\nversion = "0.1.0"\n',
    'crate/src/main.rs': 'fn main() {}\n',
    'crate/src/bin/tool.rs': 'fn main() {}\n',
    'crate/src/bin/worker.rs': 'fn main() {}\n',
    'lib/Cargo.toml': '[package]\nname = "lib"\nversion = "0.1.0"\n',
    'lib/src/lib.rs': '',
    'ws/Cargo.toml': '[workspace]\nmembers = ["crate"]\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { rust: 3 })
  assert.deepEqual(
    result.suggestions.map((item) => [item.command, item.args, item.options.cwd]).sort(),
    [
      ['cargo', ['run'], '${workspaceFolder}/crate'],
      ['cargo', ['run', '--bin', 'tool'], '${workspaceFolder}/crate'],
      ['cargo', ['run', '--bin', 'worker'], '${workspaceFolder}/crate'],
    ].sort(),
  )
  assert.ok(result.suggestions.every((item) => item.source === 'crate/Cargo.toml'))
})

test('Rust 目录型 bin 与 Cargo.toml [[bin]] 自定义入口', async (t) => {
  const root = await workspace(t, {
    'crate/Cargo.toml': `[package]
name = "crate"
version = "0.1.0"

[[bin]]
name = "custom"
path = "src/tools/custom.rs"

[[bin]]
name = "tool"
path = "src/bin/tool.rs"

[[bin]]
name = "missing"
path = "src/tools/missing.rs"

[[bin]]
name = "outside"
path = "../../outside.rs"
`,
    'crate/src/main.rs': 'fn main() {}\n',
    'crate/src/bin/tool.rs': 'fn main() {}\n',
    'crate/src/bin/dirbin/main.rs': 'fn main() {}\n',
    'crate/src/tools/custom.rs': 'fn main() {}\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { rust: 4 })
  assert.deepEqual(
    result.suggestions.map((item) => item.args).sort(),
    [
      ['run'],
      ['run', '--bin', 'custom'],
      ['run', '--bin', 'dirbin'],
      ['run', '--bin', 'tool'],
    ].sort(),
  )
  assert.equal(result.suggestions.some((item) => item.args.includes('missing')), false)
  assert.equal(result.suggestions.some((item) => item.args.includes('outside')), false)
})

test('Java Spring Boot 识别主入口并继承 Gradle 插件作用域', async (t) => {
  const root = await workspace(t, {
    'maven-parent/pom.xml': `<project>
      <build><pluginManagement><plugins><plugin>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin></plugins></pluginManagement></build>
    </project>`,
    'maven-app/pom.xml': `<project>
      <build><plugins><plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin></plugins></build>
    </project>`,
    'maven-app/src/main/java/App.java': '@SpringBootApplication\nclass App {\n  public static void main(String[] args) {}\n}\n',
    'maven-aggregator/pom.xml': `<project>
      <packaging>pom</packaging>
      <build><plugins><plugin>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin></plugins></build>
    </project>`,
    'maven-aggregator/src/main/java/App.java': '@SpringBootApplication\nclass App {\n  public static void main(String[] args) {}\n}\n',
    'maven-comment/pom.xml': `<project><!-- <artifactId>spring-boot-maven-plugin</artifactId> --></project>`,
    'gradle-app/build.gradle': `plugins { id 'org.springframework.boot' version '3.2.0' }`,
    'gradle-app/src/main/java/App.java': '@SpringBootApplication\nclass App {\n  public static void main(String[] args) {}\n}\n',
    'gradle-kts/build.gradle.kts': `plugins { id("org.springframework.boot") version "3.2.0" }`,
    'gradle-kts/src/main/kotlin/com/example/Main.kt': 'fun main(args: Array<String>) {}\n',
    'gradle-parent/build.gradle': `plugins { id 'org.springframework.boot' version '3.2.0' apply false }
subprojects { apply plugin: 'org.springframework.boot' }`,
    'gradle-parent/app/build.gradle': '',
    'gradle-parent/lib/build.gradle.kts': '',
    'gradle-parent/worker/build.gradle': '',
    'gradle-parent/app/src/main/java/com/example/App.java': `public class App {
  public static void main(String[] args) {}
}`,
    'gradle-parent/lib/src/main/kotlin/Lib.kt': 'class Lib\n',
    'gradle-parent/worker/src/main/kotlin/Main.kt': 'fun main() { SpringApplication.run(Main::class.java) }\n',
    'gradle-all/build.gradle': `allprojects { apply plugin: 'org.springframework.boot' }`,
    'gradle-all/app/build.gradle': '',
    'gradle-all-app/build.gradle': `allprojects { apply plugin: 'org.springframework.boot' }`,
    'gradle-all-app/src/main/groovy/App.groovy': 'def main() {}\n',
    'gradle-no-main/build.gradle': `plugins { id 'org.springframework.boot' version '3.2.0' }`,
    'gradle-no-main/src/main/java/Lib.java': 'class Lib {}\n',
    'gradle-plain/build.gradle': `plugins { id 'java' }`,
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { java: 6 })
  const maven = result.suggestions.filter((item) => item.command === 'mvn')
  assert.equal(maven.length, 1)
  assert.equal(maven[0].kind, 'java')
  assert.deepEqual(maven[0].args, ['-q', 'spring-boot:run'])
  assert.equal(maven[0].options.cwd, '${workspaceFolder}/maven-app')
  assert.equal(result.suggestions.some((item) => item.options.cwd === '${workspaceFolder}/maven-aggregator'), false)

  const gradle = result.suggestions.filter((item) => item.command === 'gradle')
  assert.ok(gradle.every((item) => item.kind === 'java'))
  for (const item of gradle) {
    assert.deepEqual(item.args, ['-q', 'bootRun'])
  }
  assert.deepEqual(
    gradle.map((item) => item.source).sort(),
    [
      'gradle-all-app/build.gradle',
      'gradle-app/build.gradle',
      'gradle-kts/build.gradle.kts',
      'gradle-parent/app/build.gradle',
      'gradle-parent/worker/build.gradle',
    ].sort(),
  )
  const cwds = result.suggestions.map((item) => item.options.cwd)
  assert.equal(cwds.includes('${workspaceFolder}/gradle-parent'), false)
  assert.equal(cwds.includes('${workspaceFolder}/gradle-all'), false)
  assert.equal(cwds.includes('${workspaceFolder}/gradle-all/app'), false)
  assert.equal(cwds.includes('${workspaceFolder}/gradle-parent/lib'), false)
  assert.equal(cwds.includes('${workspaceFolder}/gradle-no-main'), false)
})

test('Maven 仅按父链继承插件，modules 不兜底', async (t) => {
  const root = await workspace(t, {
    'maven-chain/pom.xml': `<project>
      <packaging>pom</packaging>
      <modules>
        <module>platform</module>
        <module>module-only</module>
      </modules>
      <build><plugins><plugin>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin></plugins></build>
    </project>`,
    'maven-chain/src/main/java/Root.java': '@SpringBootApplication\nclass Root {}\n',
    'maven-chain/platform/pom.xml': `<project>
      <parent>
        <groupId>demo</groupId>
        <artifactId>root</artifactId>
        <version>1</version>
      </parent>
      <packaging>pom</packaging>
      <modules><module>app</module></modules>
    </project>`,
    'maven-chain/platform/src/main/java/Platform.java': '@SpringBootApplication\nclass Platform {}\n',
    'maven-chain/platform/app/pom.xml': `<project>
      <parent>
        <groupId>demo</groupId>
        <artifactId>platform</artifactId>
        <version>1</version>
      </parent>
    </project>`,
    'maven-chain/platform/app/src/main/java/App.java': '@SpringBootApplication\nclass App {\n  public static void main(String[] args) {}\n}\n',
    'maven-chain/module-only/pom.xml': '<project></project>',
    'maven-chain/module-only/src/main/java/Module.java': 'public class Module { public static void main(String[] args) {} }\n',
    'maven-chain/no-plugin/pom.xml': '<project></project>',
    'maven-chain/no-plugin/src/main/java/NoPlugin.java': 'public class NoPlugin { public static void main(String[] args) {} }\n',
    'maven-chain/no-main/pom.xml': `<project>
      <parent>
        <groupId>demo</groupId>
        <artifactId>root</artifactId>
        <version>1</version>
      </parent>
    </project>`,
    'maven-chain/no-main/src/main/java/NoMain.java': 'class NoMain {}\n',
    'maven-chain/comment-main/pom.xml': `<project>
      <parent>
        <groupId>demo</groupId>
        <artifactId>root</artifactId>
        <version>1</version>
      </parent>
    </project>`,
    'maven-chain/comment-main/src/main/java/Comment.java': `// @SpringBootApplication
class Comment {
  // public static void main(String[] args) {}
}
`,
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { java: 1 })
  assert.deepEqual(
    result.suggestions.map((item) => item.options.cwd).sort(),
    ['${workspaceFolder}/maven-chain/platform/app'],
  )
  for (const suggestion of result.suggestions) {
    assert.equal(suggestion.command, 'mvn')
    assert.deepEqual(suggestion.args, ['-q', 'spring-boot:run'])
  }
})

test('Maven parent 与 Cargo bin 路径拒绝工作区外文件', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-project-scan-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const outsidePom = join(outside, 'pom.xml')
  const outsideRs = join(outside, 'escape.rs')
  await writeFile(outsidePom, `<project><build><plugins><plugin>
    <artifactId>spring-boot-maven-plugin</artifactId>
  </plugin></plugins></build></project>`)
  await writeFile(outsideRs, 'fn main() {}\n')
  const root = await workspace(t, {
    'app/pom.xml': `<project><parent><relativePath>${outsidePom.replace(/\\/g, '/')}</relativePath></parent></project>`,
    'app/src/main/java/App.java': '@SpringBootApplication\nclass App {\n  public static void main(String[] args) {}\n}\n',
    'crate/Cargo.toml': `[package]
name = "crate"
[[bin]]
name = "escape"
path = "${outsideRs.replace(/\\/g, '/')}"
`,
  })
  const result = await scanOk(root)
  assert.deepEqual(result.suggestions, [])
})

test('Maven modules 超过解析上限时置 truncated', async (t) => {
  const modules = Array.from({ length: 129 }, (_, index) => `<module>m${index}</module>`).join('')
  const root = await workspace(t, {
    'huge/pom.xml': `<project><modules>${modules}</modules></project>`,
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, true)
  assert.deepEqual(result.suggestions, [])
})

test('Maven parent 链超过深度上限时计入 incompleteEntryProbes', async (t) => {
  const files = mavenParentChainFiles('deep', {
    leafBody: `<build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build>`,
  })
  files['deep/d0/src/main/java/App.java'] = 'public class App { public static void main(String[] args) {} }\n'
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('Maven 深 parent 已生成 exec 建议时不计数', async (t) => {
  const files = mavenParentChainFiles('deep-exec', {
    rootBody: `<build><plugins><plugin>
      <artifactId>exec-maven-plugin</artifactId>
      <configuration><mainClass>demo.Main</mainClass></configuration>
    </plugin></plugins></build>`,
  })
  files['deep-exec/d0/src/main/java/demo/Main.java'] =
    'package demo;\npublic class Main { public static void main(String[] args) {} }\n'
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(result.summary, { java: 1 })
  assert.equal(result.suggestions.length, 1)
  assert.deepEqual(
    result.suggestions[0].args,
    ['-q', 'compile', 'exec:java', '-Dexec.mainClass=demo.Main'],
  )
})

test('Maven packaging=pom 聚合模块不计数', async (t) => {
  const files = mavenParentChainFiles('aggregate', {
    rootBody: '<packaging>pom</packaging>',
  })
  files['aggregate/d0/src/main/java/App.java'] =
    'public class App { public static void main(String[] args) {} }\n'
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(result.suggestions, [])
})

test('Maven 深 parent 库模块无 main 不计数', async (t) => {
  const root = await workspace(t, mavenParentChainFiles('library'))
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(result.suggestions, [])
})

test('Maven 深 parent 且 main 探测不完整时只保留 Java 计数', async (t) => {
  const files = mavenParentChainFiles('main-budget')
  files['main-budget/d0/src/main/java/Big.java'] = `${'x'.repeat(JAVA_MAIN_SCAN_BYTES + 1)}
public class Big {}
`
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('Maven exec 插件与 Spring Boot 可并存且排除 pluginManagement 与 profile', async (t) => {
  const root = await workspace(t, {
    'exec-both/pom.xml': `<project><build><plugins>
      <plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin>
      <plugin>
        <artifactId>exec-maven-plugin</artifactId>
        <configuration><mainClass>com.example.ExecApp</mainClass></configuration>
      </plugin>
    </plugins></build></project>`,
    'exec-both/src/main/java/com/example/ExecApp.java':
      'package com.example;\npublic class ExecApp { public static void main(String[] args) {} }\n',
    'exec-only/pom.xml': `<project><build><plugins><plugin>
      <artifactId>exec-maven-plugin</artifactId>
      <configuration><mainClass>demo.Main</mainClass></configuration>
    </plugin></plugins></build></project>`,
    'exec-only/src/main/java/demo/Main.java':
      'package demo;\npublic class Main { public static void main(String[] args) {} }\n',
    'exec-no-main/pom.xml': `<project><build><plugins><plugin>
      <artifactId>exec-maven-plugin</artifactId>
      <configuration><mainClass>demo.Main</mainClass></configuration>
    </plugin></plugins></build></project>`,
    'exec-no-main/src/main/java/demo/Lib.java': 'package demo;\npublic class Lib {}\n',
    'exec-plugin-management/pom.xml': `<project><build><pluginManagement><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin><plugin>
      <artifactId>exec-maven-plugin</artifactId>
      <configuration><mainClass>demo.Main</mainClass></configuration>
    </plugin></plugins></pluginManagement></build></project>`,
    'exec-plugin-management/src/main/java/demo/Main.java':
      'package demo;\npublic class Main { public static void main(String[] args) {} }\n',
    'exec-profile/pom.xml': `<project><profiles><profile><id>x</id><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin><plugin>
      <artifactId>exec-maven-plugin</artifactId>
      <configuration><mainClass>demo.Main</mainClass></configuration>
    </plugin></plugins></build></profile></profiles></project>`,
    'exec-profile/src/main/java/demo/Main.java':
      'package demo;\npublic class Main { public static void main(String[] args) {} }\n',
    'exec-invalid-class/pom.xml': `<project><build><plugins><plugin>
      <artifactId>exec-maven-plugin</artifactId>
      <configuration><mainClass>../escape</mainClass></configuration>
    </plugin></plugins></build></project>`,
    'exec-invalid-class/src/main/java/App.java':
      'public class App { public static void main(String[] args) {} }\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { java: 3 })
  const maven = result.suggestions.filter((item) => item.command === 'mvn')
  assert.equal(maven.length, 3)
  const both = maven.filter((item) => item.options.cwd === '${workspaceFolder}/exec-both')
  assert.equal(both.length, 2)
  const springBoot = both.find((item) => item.args[1] === 'spring-boot:run')
  assert.deepEqual(springBoot.args, ['-q', 'spring-boot:run'])
  const exec = both.find((item) => item.args[2] === 'exec:java')
  assert.deepEqual(exec.args, ['-q', 'compile', 'exec:java', '-Dexec.mainClass=com.example.ExecApp'])
  const only = maven.find((item) => item.options.cwd === '${workspaceFolder}/exec-only')
  assert.deepEqual(only.args, ['-q', 'compile', 'exec:java', '-Dexec.mainClass=demo.Main'])
  for (const project of ['exec-plugin-management', 'exec-profile', 'exec-no-main', 'exec-invalid-class']) {
    assert.equal(maven.some((item) => item.options.cwd === `\${workspaceFolder}/${project}`), false)
  }
})

test('Java 主入口忽略字符串字面量但保留字符串外代码', async (t) => {
  const root = await workspace(t, {
    'declared/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
    'declared/src/main/java/Strings.java': `class Strings {
  String annotation = "@SpringBootApplication";
  String main = "static void main(String[] args) {}";
  String spring = "SpringApplication.run(Strings.class, args);";
  String groovy = "def main() {}";
  String kotlin = "fun main() {}";
}
`,
    'real/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
    'real/src/main/java/Real.java': `class Real {
  String fake = "static void main(String[] args) {}";
  // static void main(String[] args) {}
  public static void main(String[] args) {}
}
`,
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { java: 1 })
  assert.equal(result.suggestions[0].options.cwd, '${workspaceFolder}/real')
})

test('Java 主入口探测文件预算耗尽时计入 incompleteEntryProbes', async (t) => {
  const files = {
    'budget/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
  }
  for (let i = 0; i < JAVA_MAIN_SCAN_FILES; i += 1) {
    files[`budget/src/main/java/A${String(i).padStart(4, '0')}.java`] = 'class Filler {}\n'
  }
  files['budget/src/main/java/ZMain.java'] = 'public class ZMain { public static void main(String[] args) {} }\n'
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('Java 主入口探测覆盖 1786 文件模块', async (t) => {
  const files = {
    'java-library/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
  }
  for (let i = 0; i < JAVA_LIBRARY_MODULE_FILES; i += 1) {
    files[`java-library/src/main/java/A${String(i).padStart(4, '0')}.java`] = 'class Filler {}\n'
  }
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(result.suggestions, [])
})

test('Java 主入口探测目录预算耗尽时计入 incompleteEntryProbes', async (t) => {
  const files = {
    'budget-dirs/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
    'budget-dirs/src/main/java/z-main/Main.java': 'public class Main { public static void main(String[] args) {} }\n',
  }
  for (let index = 0; index < JAVA_MAIN_SCAN_DIRS; index += 1) {
    files[`budget-dirs/src/main/java/d${String(index).padStart(4, '0')}/.keep`] = ''
  }
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('Java 主入口探测深度预算耗尽时计入 incompleteEntryProbes', async (t) => {
  const deepPath = Array.from(
    { length: JAVA_MAIN_SCAN_DEPTH + 1 },
    (_, index) => `d${index}`,
  ).join('/')
  const root = await workspace(t, {
    'budget-depth/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
    [`budget-depth/src/main/java/${deepPath}/Main.java`]:
      'public class Main { public static void main(String[] args) {} }\n',
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('Java 主入口单文件超过探测上限时计入 incompleteEntryProbes', async (t) => {
  const root = await workspace(t, {
    'large-main/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
    'large-main/src/main/java/Big.java': `${'x'.repeat(JAVA_MAIN_SCAN_BYTES + 1)}
public class Big { public static void main(String[] args) {} }
`,
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('Java 主入口探测只接受候选源文件', async (t) => {
  const root = await workspace(t, {
    'java-ignore/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
    'java-ignore/src/main/java/Notes.txt': 'x'.repeat(JAVA_MAIN_SCAN_BYTES + 1),
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(result.suggestions, [])
})

test('Java 主入口总读取字节超限时计入 incompleteEntryProbes', async (t) => {
  const files = {
    'java-read-budget/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
  }
  const fileCount = Math.floor(JAVA_MAIN_SCAN_READ_BYTES / JAVA_MAIN_SCAN_BYTES) + 1
  const source = 'x'.repeat(JAVA_MAIN_SCAN_BYTES)
  for (let index = 0; index < fileCount; index += 1) {
    files[`java-read-budget/src/main/java/A${String(index).padStart(3, '0')}.java`] = source
  }
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('Java 主入口读取失败时计入 incompleteEntryProbes', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('需要非 root 的 POSIX 权限语义')
    return
  }
  const root = await workspace(t, {
    'unreadable-main/pom.xml': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
    'unreadable-main/src/main/java/App.java':
      'public class App { public static void main(String[] args) {} }\n',
  })
  const source = join(root, 'unreadable-main', 'src', 'main', 'java', 'App.java')
  await chmod(source, 0o000)
  try {
    const result = await scanOk(root)
    assert.equal(result.truncated, false)
    assert.equal(result.diagnostics.incompleteEntryProbes, 1)
    assert.deepEqual(result.suggestions, [])
  } finally {
    await chmod(source, 0o644)
  }
})

test('Gradle settings include、定向作用域与 application 插件', async (t) => {
  const root = await workspace(t, {
    'gradle-settings/settings.gradle': `rootProject.name = 'multi'
include ':app',
        ':service:api'
`,
    'gradle-settings/build.gradle': `project(':app') {
  apply plugin: 'org.springframework.boot'
}
project(':service:api') {
  apply plugin: 'application'
  application { mainClass = 'com.example.Api' }
}
`,
    'gradle-settings/app/build.gradle': '',
    'gradle-settings/app/src/main/java/App.java': '@SpringBootApplication\nclass App {\n  public static void main(String[] args) {}\n}\n',
    'gradle-settings/service/build.gradle': '',
    'gradle-settings/service/api/build.gradle': '',
    'gradle-settings/service/api/src/main/java/Api.java': 'public class Api { public static void main(String[] args) {} }\n',
    'gradle-settings/not-included/build.gradle': `plugins { id 'org.springframework.boot' version '3.2.0' }`,
    'gradle-settings/not-included/src/main/java/NotIncluded.java': '@SpringBootApplication\nclass NotIncluded {}\n',
    'gradle-app/build.gradle': `plugins { id 'application' }
application { mainClass = 'com.example.App' }
`,
    'gradle-app/src/main/java/App.java': 'public class App { public static void main(String[] args) {} }\n',
    'gradle-app-no-main/build.gradle': `plugins { id 'application' }
application { mainClass = 'com.example.App' }
`,
    'gradle-app-no-main/src/main/java/Lib.java': 'class Lib {}\n',
    'gradle-app-no-class/build.gradle': `plugins { id 'application' }`,
    'gradle-app-no-class/src/main/java/App.java': 'public class App { public static void main(String[] args) {} }\n',
    'gradle-app-kts/build.gradle.kts': `plugins { id("application") }
application { mainClass.set("com.example.Main") }
`,
    'gradle-app-kts/src/main/kotlin/Main.kt': 'fun main() {}\n',
    'gradle-app-bare/build.gradle.kts': `plugins { application }
application { mainClass.set("com.example.Bare") }
`,
    'gradle-app-bare/src/main/kotlin/Main.kt': 'fun main() {}\n',
    'gradle-kts-settings/settings.gradle.kts': 'include(":server")\n',
    'gradle-kts-settings/build.gradle.kts': 'project(":server") { apply(plugin = "org.springframework.boot") }\n',
    'gradle-kts-settings/server/build.gradle.kts': '',
    'gradle-kts-settings/server/src/main/kotlin/Main.kt': 'fun main() {}\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { java: 6 })
  const gradle = result.suggestions.filter((item) => item.command === 'gradle')
  assert.equal(gradle.filter((item) => item.args[1] === 'bootRun').length, 2)
  assert.equal(gradle.filter((item) => item.args[1] === 'run').length, 4)
  const cwds = gradle.map((item) => item.options.cwd)
  assert.equal(cwds.includes('${workspaceFolder}/gradle-settings/not-included'), false)
  assert.equal(cwds.includes('${workspaceFolder}/gradle-app-no-main'), false)
  assert.equal(cwds.includes('${workspaceFolder}/gradle-app-no-class'), false)
  assert.equal(
    gradle.some((item) => item.options.cwd === '${workspaceFolder}/gradle-settings/app' && item.args[1] === 'bootRun'),
    true,
  )
  assert.equal(
    gradle.some((item) => item.options.cwd === '${workspaceFolder}/gradle-settings/service/api' && item.args[1] === 'run'),
    true,
  )
})

test('Gradle settings 超限时子工程不按独立项目生成', async (t) => {
  const root = await workspace(t, {
    'gradle-oversized/settings.gradle': `include ':child'\n//${'x'.repeat(2048)}\n`,
    'gradle-oversized/build.gradle': `plugins { id 'org.springframework.boot' version '3.2.0' }`,
    'gradle-oversized/src/main/java/RootApp.java': 'public class RootApp { public static void main(String[] args) {} }\n',
    'gradle-oversized/child/build.gradle': `plugins { id 'org.springframework.boot' version '3.2.0' }`,
    'gradle-oversized/child/src/main/java/ChildApp.java': 'public class ChildApp { public static void main(String[] args) {} }\n',
  })
  const result = await scanOk(root, { maxManifestBytes: 512 })
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.oversizedManifests, 1)
  assert.deepEqual(result.summary, { java: 1 })
  assert.deepEqual(
    result.suggestions.map((item) => item.options.cwd),
    ['${workspaceFolder}/gradle-oversized'],
  )
})

test('Gradle include 超过解析上限时置 truncated', async (t) => {
  const includes = Array.from({ length: 257 }, (_, index) => `include ':m${index}'`).join('\n')
  const root = await workspace(t, {
    'many/settings.gradle': `${includes}\n`,
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, true)
  assert.deepEqual(result.suggestions, [])
})

test('Gradle 自定义 projectDir 与变量 include 映射', async (t) => {
  const root = await workspace(t, {
    'gradle-project-dir/settings.gradle': `def app = ':app'
include app
project(':app').projectDir = file('apps/app')
include ':service'
project(':service') {
  projectDir = file('services/service')
}
`,
    'gradle-project-dir/build.gradle': `project(':app') {
  apply plugin: 'org.springframework.boot'
}
project(':service') {
  apply plugin: 'org.springframework.boot'
}
`,
    'gradle-project-dir/app/build.gradle': '',
    'gradle-project-dir/app/src/main/java/DefaultApp.java':
      'public class DefaultApp { public static void main(String[] args) {} }\n',
    'gradle-project-dir/service/build.gradle': '',
    'gradle-project-dir/service/src/main/java/DefaultService.java':
      'public class DefaultService { public static void main(String[] args) {} }\n',
    'gradle-project-dir/apps/app/build.gradle': '',
    'gradle-project-dir/apps/app/src/main/java/App.java':
      'public class App { public static void main(String[] args) {} }\n',
    'gradle-project-dir/services/service/build.gradle': '',
    'gradle-project-dir/services/service/src/main/java/Service.java':
      'public class Service { public static void main(String[] args) {} }\n',
    'gradle-project-dir-kts/settings.gradle.kts': `val kapp = ":kapp"
include(kapp)
project(":kapp").projectDir = File("apps/kapp")
`,
    'gradle-project-dir-kts/build.gradle.kts':
      'project(":kapp") { apply(plugin = "org.springframework.boot") }\n',
    'gradle-project-dir-kts/kapp/build.gradle.kts': '',
    'gradle-project-dir-kts/kapp/src/main/kotlin/Default.kt': 'fun main() {}\n',
    'gradle-project-dir-kts/apps/kapp/build.gradle.kts': '',
    'gradle-project-dir-kts/apps/kapp/src/main/kotlin/Main.kt': 'fun main() {}\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { java: 3 })
  const gradle = result.suggestions.filter((item) => item.command === 'gradle')
  assert.deepEqual(
    gradle.map((item) => item.options.cwd).sort(),
    [
      '${workspaceFolder}/gradle-project-dir/apps/app',
      '${workspaceFolder}/gradle-project-dir/services/service',
      '${workspaceFolder}/gradle-project-dir-kts/apps/kapp',
    ].sort(),
  )
  assert.equal(gradle.every((item) => item.args[1] === 'bootRun'), true)
})

test('Gradle projectDir 拒绝工作区外路径', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-gradle-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await mkdir(join(outside, 'src', 'main', 'java'), { recursive: true })
  await writeFile(join(outside, 'build.gradle'), "plugins { id 'org.springframework.boot' version '3.2.0' }\n")
  await writeFile(
    join(outside, 'src', 'main', 'java', 'Outside.java'),
    'public class Outside { public static void main(String[] args) {} }\n',
  )
  const root = await workspace(t, {
    'gradle-project-dir-escape/settings.gradle': `include ':app'
project(':app').projectDir = file('${outside.replace(/\\/g, '/')}')
`,
    'gradle-project-dir-escape/build.gradle':
      "project(':app') { apply plugin: 'org.springframework.boot' }\n",
    'gradle-project-dir-escape/app/build.gradle': '',
    'gradle-project-dir-escape/app/src/main/java/Default.java':
      'public class Default { public static void main(String[] args) {} }\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.suggestions, [])
})

test('Gradle projectDir 拒绝符号链接路径', async (t) => {
  const root = await workspace(t, {
    'gradle-project-dir-link/settings.gradle': `include ':app'
project(':app').projectDir = file('link')
`,
    'gradle-project-dir-link/build.gradle':
      "project(':app') { apply plugin: 'org.springframework.boot' }\n",
    'gradle-project-dir-link/app/build.gradle': '',
    'gradle-project-dir-link/app/src/main/java/Default.java':
      'public class Default { public static void main(String[] args) {} }\n',
    'gradle-project-dir-link/real-app/build.gradle': '',
    'gradle-project-dir-link/real-app/src/main/java/Real.java':
      'public class Real { public static void main(String[] args) {} }\n',
  })
  const link = join(root, 'gradle-project-dir-link', 'link')
  try {
    await symlink(
      join(root, 'gradle-project-dir-link', 'real-app'),
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
  } catch {
    t.skip('当前平台无法创建目录符号链接')
    return
  }
  const result = await scanOk(root)
  assert.deepEqual(result.suggestions, [])
})

test('.NET 识别 Worker 与 vbproj 并跳过类库', async (t) => {
  const root = await workspace(t, {
    'exe/App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
    'lib/Lib.csproj': `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><OutputType>Library</OutputType></PropertyGroup>
    </Project>`,
    'web/Web.fsproj': `<Project Sdk="Microsoft.NET.Sdk.Web">
      <PropertyGroup></PropertyGroup>
    </Project>`,
    'win/Win.csproj': `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><OutputType>WinExe</OutputType></PropertyGroup>
    </Project>`,
    'worker/Worker.csproj': `<Project Sdk="Microsoft.NET.Sdk.Worker">
      <PropertyGroup></PropertyGroup>
    </Project>`,
    'vb/Vb.vbproj': `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { dotnet: 5 })
  assert.deepEqual(
    result.suggestions.map((item) => [item.args, item.options.cwd]).sort(),
    [
      [['run', '--project', 'App.csproj'], '${workspaceFolder}/exe'],
      [['run', '--project', 'Web.fsproj'], '${workspaceFolder}/web'],
      [['run', '--project', 'Win.csproj'], '${workspaceFolder}/win'],
      [['run', '--project', 'Worker.csproj'], '${workspaceFolder}/worker'],
      [['run', '--project', 'Vb.vbproj'], '${workspaceFolder}/vb'],
    ].sort(),
  )
})

test('.NET Directory.Build.props 沿目录传递 OutputType', async (t) => {
  const root = await workspace(t, {
    'props-root/Directory.Build.props': `<Project>
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
    'props-root/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'props-root/lib/Lib.csproj': `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><OutputType>Library</OutputType></PropertyGroup>
    </Project>`,
    'props-root/nested/Directory.Build.props': `<Project>
      <PropertyGroup><OutputType>Library</OutputType></PropertyGroup>
    </Project>`,
    'props-root/nested/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'props-root/nested/override/App.csproj': `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
    'props-root/empty/Directory.Build.props': '<Project></Project>',
    'props-root/empty/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'props-root/empty/deeper/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'props-root/win/Directory.Build.props': `<Project>
      <PropertyGroup><OutputType>WinExe</OutputType></PropertyGroup>
    </Project>`,
    'props-root/win/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { dotnet: 3 })
  assert.deepEqual(
    result.suggestions.map((item) => item.options.cwd).sort(),
    [
      '${workspaceFolder}/props-root/app',
      '${workspaceFolder}/props-root/nested/override',
      '${workspaceFolder}/props-root/win/app',
    ].sort(),
  )
})

test('.NET Directory.Build.props 显式导入链继承 OutputType', async (t) => {
  const root = await workspace(t, {
    'dotnet-import/shared/Directory.Build.props': `<Project>
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
    'dotnet-import/win/Directory.Build.props':
      '<Project><Import Project="..\\shared\\Directory.Build.props" /></Project>',
    'dotnet-import/win/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import/unix/Directory.Build.props':
      '<Project><Import Project="../shared/Directory.Build.props" /></Project>',
    'dotnet-import/unix/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import/chain/mid/Directory.Build.props':
      '<Project><Import Project="../../shared/Directory.Build.props" /></Project>',
    'dotnet-import/chain/leaf/Directory.Build.props':
      '<Project><Import Project="../mid/Directory.Build.props" /></Project>',
    'dotnet-import/chain/leaf/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import/no-import/Directory.Build.props': '<Project></Project>',
    'dotnet-import/no-import/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import/prefix/Directory.Build.props':
      '<Project><Import Project="$(MSBuildThisFileDirectory)..\\shared\\Directory.Build.props" /></Project>',
    'dotnet-import/prefix/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import/prefix-slash/Directory.Build.props':
      '<Project><Import Project="$(MSBuildThisFileDirectory)\\..\\shared\\Directory.Build.props" /></Project>',
    'dotnet-import/prefix-slash/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import/own/Directory.Build.props':
      `<Project><Import Project="../shared/Directory.Build.props" />
        <PropertyGroup><OutputType>Library</OutputType></PropertyGroup>
      </Project>`,
    'dotnet-import/own/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import-parent/Directory.Build.props': `<Project>
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
    'dotnet-import-parent/child/Directory.Build.props':
      '<Project><Import Project="..\\Directory.Build.props" /></Project>',
    'dotnet-import-parent/child/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.summary, { dotnet: 6 })
  assert.deepEqual(
    result.suggestions.map((item) => item.options.cwd).sort(),
    [
      '${workspaceFolder}/dotnet-import/chain/leaf',
      '${workspaceFolder}/dotnet-import/prefix',
      '${workspaceFolder}/dotnet-import/prefix-slash',
      '${workspaceFolder}/dotnet-import/unix',
      '${workspaceFolder}/dotnet-import/win',
      '${workspaceFolder}/dotnet-import-parent/child',
    ].sort(),
  )
})

test('.NET Directory.Build.props Import 目录预算耗尽时计入 incompleteEntryProbes', async (t) => {
  const files = {
    'dotnet-import-many/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
  }
  const imports = []
  for (let index = 0; index < DOTNET_IMPORT_SCAN_DIRS; index += 1) {
    const tag = String(index).padStart(3, '0')
    files[`dotnet-import-many/props/p${tag}/Directory.Build.props`] = '<Project></Project>'
    imports.push(`<Import Project="../props/p${tag}/Directory.Build.props" />`)
  }
  files['dotnet-import-many/app/Directory.Build.props'] = `<Project>${imports.join('')}</Project>`
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('.NET Directory.Build.props Import 读取预算耗尽时计入 incompleteEntryProbes', async (t) => {
  const files = {
    'dotnet-import-reads/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
  }
  const imports = []
  for (let index = 0; index < DOTNET_IMPORT_SCAN_READS; index += 1) {
    const tag = String(index).padStart(3, '0')
    files[`dotnet-import-reads/app/p${tag}.props`] = '<Project></Project>'
    imports.push(`<Import Project="p${tag}.props" />`)
  }
  files['dotnet-import-reads/app/Directory.Build.props'] = `<Project>${imports.join('')}</Project>`
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('.NET Directory.Build.props 重复 Import 文件预算耗尽时计入 incompleteEntryProbes', async (t) => {
  const root = await workspace(t, {
    'dotnet-import-duplicate/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import-duplicate/app/shared.props': '<Project></Project>',
    'dotnet-import-duplicate/app/Directory.Build.props':
      `<Project>${'<Import Project="shared.props" />'.repeat(DOTNET_IMPORT_SCAN_FILES)}</Project>`,
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('.NET Directory.Build.props 超深 Import 链时计入 incompleteEntryProbes', async (t) => {
  const files = {
    'dotnet-import-deep/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
  }
  const chainLength = DOTNET_IMPORT_SCAN_DEPTH + 2
  for (let index = 0; index < chainLength; index += 1) {
    const tag = String(index).padStart(3, '0')
    if (index === chainLength - 1) {
      files[`dotnet-import-deep/props/p${tag}/Directory.Build.props`] = `<Project>
        <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
      </Project>`
      continue
    }
    const next = String(index + 1).padStart(3, '0')
    files[`dotnet-import-deep/props/p${tag}/Directory.Build.props`] =
      `<Project><Import Project="../p${next}/Directory.Build.props" /></Project>`
  }
  files['dotnet-import-deep/app/Directory.Build.props'] =
    '<Project><Import Project="../props/p000/Directory.Build.props" /></Project>'
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(result.suggestions, [])
})

test('.NET Directory.Build.props 预算超限但无 csproj 不计数', async (t) => {
  const root = await workspace(t, {
    'dotnet-no-project/app/shared.props': '<Project></Project>',
    'dotnet-no-project/app/Directory.Build.props':
      `<Project>${'<Import Project="shared.props" />'.repeat(DOTNET_IMPORT_SCAN_FILES)}</Project>`,
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(result.suggestions, [])
})

test('.NET Directory.Build.props 预算超限但 csproj 自带 OutputType 或 Web SDK 不计数', async (t) => {
  const overLimitProps =
    `<Project>${'<Import Project="shared.props" />'.repeat(DOTNET_IMPORT_SCAN_FILES)}</Project>`
  const ownRoot = await workspace(t, {
    'dotnet-own/app/shared.props': '<Project></Project>',
    'dotnet-own/app/Directory.Build.props': overLimitProps,
    'dotnet-own/app/App.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>',
  })
  const own = await scanOk(ownRoot)
  assert.equal(own.truncated, false)
  assert.equal(own.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(own.summary, { dotnet: 1 })
  assert.equal(own.suggestions.length, 1)

  const webRoot = await workspace(t, {
    'dotnet-web/app/shared.props': '<Project></Project>',
    'dotnet-web/app/Directory.Build.props': overLimitProps,
    'dotnet-web/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
  })
  const web = await scanOk(webRoot)
  assert.equal(web.truncated, false)
  assert.equal(web.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(web.summary, { dotnet: 1 })
  assert.equal(web.suggestions.length, 1)
})

test('.NET Directory.Build.props 拒绝越界与循环导入', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-dotnet-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const outsideProps = join(outside, 'Directory.Build.props')
  await writeFile(outsideProps, `<Project>
    <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
  </Project>`)
  const root = await workspace(t, {
    'dotnet-import-escape/Directory.Build.props': `<Project>
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
    'dotnet-import-escape/app/Directory.Build.props':
      `<Project><Import Project="${outsideProps.replace(/\\/g, '/')}" /></Project>`,
    'dotnet-import-escape/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    'dotnet-import-cycle/Directory.Build.props': `<Project>
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
    'dotnet-import-cycle/a/Directory.Build.props':
      '<Project><Import Project="../b/Directory.Build.props" /></Project>',
    'dotnet-import-cycle/b/Directory.Build.props':
      '<Project><Import Project="../a/Directory.Build.props" /></Project>',
    'dotnet-import-cycle/a/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.suggestions, [])
})

test('.NET Directory.Build.props 拒绝符号链接导入', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-dotnet-link-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(join(outside, 'Directory.Build.props'), `<Project>
    <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
  </Project>`)
  const root = await workspace(t, {
    'dotnet-import-link/Directory.Build.props': `<Project>
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
    'dotnet-import-link/app/Directory.Build.props':
      '<Project><Import Project="../link/Directory.Build.props" /></Project>',
    'dotnet-import-link/app/App.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>',
  })
  try {
    await symlink(
      outside,
      join(root, 'dotnet-import-link', 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
  } catch {
    t.skip('当前平台无法创建目录符号链接')
    return
  }
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.suggestions, [])
})

test('PHP composer 只过滤明确事件并生成 artisan', async (t) => {
  const root = await workspace(t, {
    'composer.json': JSON.stringify({
      scripts: {
        test: 'phpunit',
        build: 'echo build',
        init: 'echo init',
        command: 'echo command',
        'pre-install-cmd': 'echo pre',
        'post-update-cmd': 'echo post',
        'pre-command-run': 'echo lifecycle',
        'pre-install': 'echo custom one',
        'pre-deploy': 'echo custom two',
      },
    }),
    artisan: '#!/usr/bin/env php\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { php: 5 })
  assert.deepEqual(
    result.suggestions.map((item) => [item.command, item.args]).sort(),
    [
      ['composer', ['run', 'test']],
      ['composer', ['run', 'build']],
      ['composer', ['run', 'pre-install']],
      ['composer', ['run', 'pre-deploy']],
      ['php', ['artisan', 'serve']],
    ].sort(),
  )
})

test('Ruby on Rails 与 Rack 入口', async (t) => {
  const root = await workspace(t, {
    'railsapp/Gemfile': 'source "https://rubygems.org"\n',
    'railsapp/config/application.rb': 'module App; end\n',
    'railsapp/config.ru': 'run App\n',
    'rackapp/Gemfile': 'source "https://rubygems.org"\n',
    'rackapp/config.ru': 'run App\n',
    'gemlib/Gemfile': 'source "https://rubygems.org"\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { ruby: 2 })
  const rails = result.suggestions.find((item) => item.options.cwd === '${workspaceFolder}/railsapp')
  assert.equal(rails.command, 'bundle')
  assert.deepEqual(rails.args, ['exec', 'rails', 'server'])
  const rack = result.suggestions.find((item) => item.options.cwd === '${workspaceFolder}/rackapp')
  assert.equal(rack.command, 'bundle')
  assert.deepEqual(rack.args, ['exec', 'rackup'])
  assert.equal(rack.source, 'rackapp/config.ru')
  assert.equal(
    result.suggestions.some(
      (item) => item.options.cwd === '${workspaceFolder}/railsapp' && item.args.includes('rackup'),
    ),
    false,
  )
})

test('Elixir Phoenix 需要 config 与 lib endpoint', async (t) => {
  const root = await workspace(t, {
    'mix.exs': `defmodule Demo.MixProject do
      use Mix.Project
      def application do
        [extra_applications: [:logger]]
      end
      defp deps, do: [{:phoenix, "~> 1.7"}]
    end`,
    'config/config.exs': 'import Config\n',
    'lib/demo_web/endpoint.ex': '',
    'mixlib/mix.exs': `defmodule Lib.MixProject do
      def application do
        []
      end
    end`,
    'phoenix_no_config/mix.exs': `defmodule NoConfig.MixProject do
      def application do
        []
      end
      defp deps, do: [{:phoenix, "~> 1.7"}]
    end`,
    'phoenix_no_endpoint/mix.exs': `defmodule NoEndpoint.MixProject do
      def application do
        []
      end
      defp deps, do: [{:phoenix, "~> 1.7"}]
    end`,
    'phoenix_no_endpoint/config/config.exs': 'import Config\n',
    'phoenix_no_endpoint/lib/phoenix_no_endpoint.ex': '',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { elixir: 1 })
  const [suggestion] = result.suggestions
  assert.equal(suggestion.command, 'mix')
  assert.deepEqual(suggestion.args, ['phx.server'])
  assert.equal(suggestion.options.cwd, null)
})

test('Elixir endpoint 探测不因无关 .ex 文件耗尽预算', async (t) => {
  const files = {
    'budget/mix.exs': `defmodule Budget.MixProject do
      use Mix.Project
      def application do
        [extra_applications: [:logger]]
      end
      defp deps, do: [{:phoenix, "~> 1.7"}]
    end`,
    'budget/config/config.exs': 'import Config\n',
  }
  for (let index = 0; index < ELIXIR_ENDPOINT_SCAN_FILES; index += 1) {
    files[`budget/lib/a${String(index).padStart(3, '0')}.ex`] = ''
  }
  files['budget/lib/endpoint.ex'] = ''
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(result.summary, { elixir: 1 })
  assert.equal(result.suggestions.length, 1)
})

test('Elixir endpoint 探测最终找到时不计数', async (t) => {
  const deep = Array.from(
    { length: ELIXIR_ENDPOINT_SCAN_DEPTH + 1 },
    (_, index) => `d${index}`,
  ).join('/')
  const root = await workspace(t, {
    'mix.exs': `defmodule Demo.MixProject do
      use Mix.Project
      def application do
        [extra_applications: [:logger]]
      end
      defp deps, do: [{:phoenix, "~> 1.7"}]
    end`,
    'config/config.exs': 'import Config\n',
    'lib/endpoint.ex': '',
    [`lib/${deep}/NoEndpoint.ex`]: '',
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(result.summary, { elixir: 1 })
})

test('Scala sbt 需要真实主入口', async (t) => {
  const root = await workspace(t, {
    'build.sbt': 'name := "app"\n',
    'src/main/scala/Main.scala': 'object Main { def main(args: Array[String]): Unit = {} }\n',
    'annotation/build.sbt': 'name := "annotated"\n',
    'annotation/src/main/scala/Run.scala': '@main def run(): Unit = ()\n',
    'app-entry/build.sbt': 'name := "app-entry"\n',
    'app-entry/src/main/scala/Main.scala': 'object Main extends App { println("run") }\n',
    'lib/build.sbt': 'name := "lib"\n',
    'lib/src/main/scala/Lib.scala': `object Lib {
  // @main def ignored(): Unit = ()
  // object Ignored extends App
  val fake = "def main(args: Array[String]): Unit = {}; object Fake extends App with Serializable"
}
`,
    'notrun/build.sbt': 'name := "other"\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { scala: 3 })
  const cwds = result.suggestions.map((item) => item.options.cwd)
  assert.ok(cwds.includes(null))
  assert.ok(cwds.includes('${workspaceFolder}/annotation'))
  assert.ok(cwds.includes('${workspaceFolder}/app-entry'))
  assert.ok(result.suggestions.every((item) => item.command === 'sbt' && item.args[0] === 'run'))
})

test('Scala 入口探测最终找到时不计数，未找到且不完整时计数', async (t) => {
  const hugeScala = `object Huge {\n${'x'.repeat(JAVA_MAIN_SCAN_BYTES + 1)}\n}\n`
  const foundRoot = await workspace(t, {
    'scala-huge/build.sbt': 'name := "scala-huge"\n',
    'scala-huge/src/main/scala/AHuge.scala': hugeScala,
    'scala-huge/src/main/scala/ZMain.scala':
      'object ZMain { def main(args: Array[String]): Unit = {} }\n',
  })
  const found = await scanOk(foundRoot)
  assert.equal(found.truncated, false)
  assert.equal(found.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(found.summary, { scala: 1 })

  const missingRoot = await workspace(t, {
    'scala-missing/build.sbt': 'name := "scala-missing"\n',
    'scala-missing/src/main/scala/AHuge.scala': hugeScala,
  })
  const missing = await scanOk(missingRoot)
  assert.equal(missing.truncated, false)
  assert.equal(missing.diagnostics.incompleteEntryProbes, 1)
  assert.deepEqual(missing.suggestions, [])
})

test('Scala 多模块按真实主入口生成模块 run', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-scala-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await mkdir(join(outside, 'src', 'main', 'scala'), { recursive: true })
  await writeFile(
    join(outside, 'src', 'main', 'scala', 'Escape.scala'),
    'object Escape { def main(args: Array[String]): Unit = {} }\n',
  )
  const root = await workspace(t, {
    'scala-multi/build.sbt': `lazy val root = (project in file(".")).aggregate(core, api, cli, lib, nosrc, escape)
lazy val core = (project in file("modules/core"))
lazy val api = project.in(file("apps/api"))
lazy val cli = (project in file("apps/cli"))
lazy val lib = (project in file("modules/lib"))
lazy val nosrc = (project in file("tools/nosrc"))
lazy val escape = (project in file("${outside.replace(/\\/g, '/')}"))
`,
    'scala-multi/modules/core/src/main/scala/Core.scala':
      'object Core extends App with Serializable { println("run") }\n',
    'scala-multi/apps/api/src/main/java/App.java':
      'public class App { public static void main(String[] args) {} }\n',
    'scala-multi/apps/cli/src/main/scala/Run.scala': '@main def run(): Unit = ()\n',
    'scala-multi/modules/lib/src/main/scala/Lib.scala': `object Lib {
  // object LibComment extends App
  val fake = "object LibString extends App with Serializable"
}
`,
    'scala-multi/modules/lib/src/main/java/Lib.java': 'public class Lib {}\n',
    'scala-multi/tools/nosrc/README.md': '',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { scala: 3 })
  assert.deepEqual(
    result.suggestions.map((item) => item.args).sort(),
    [['-q', 'api/run'], ['-q', 'cli/run'], ['-q', 'core/run']].sort(),
  )
  assert.equal(
    result.suggestions.every((item) => item.options.cwd === '${workspaceFolder}/scala-multi'),
    true,
  )
  assert.equal(result.suggestions.some((item) => item.args[0] === 'run'), false)
})

test('Scala build.sbt 模块数量超过上限时置 truncated', async (t) => {
  const modules = Array.from(
    { length: 129 },
    (_, index) => `lazy val m${index} = (project in file("modules/m${index}"))`,
  ).join('\n')
  const root = await workspace(t, {
    'scala-many/build.sbt': `${modules}\n`,
  })
  const result = await scanOk(root)
  assert.equal(result.truncated, true)
  assert.deepEqual(result.suggestions, [])
})

test('Dart 与 Flutter 区分运行方式且 Flutter 需要 lib/main.dart', async (t) => {
  const root = await workspace(t, {
    'flutter_app/pubspec.yaml': `name: demo
environment:
  sdk: ">=3.0.0 <4.0.0"
dependencies:
  flutter:
    sdk: flutter
`,
    'flutter_lib/lib/plugin.dart': '',
    'flutter_app/lib/main.dart': '',
    'flutter_platform/pubspec.yaml': `name: demo_platform
dependencies:
  flutter:
    sdk: flutter
`,
    'flutter_platform/android/app/build.gradle': '',
    'flutter_lib/pubspec.yaml': `name: demo_plugin
dependencies:
  flutter:
    sdk: flutter
`,
    'dart_app/pubspec.yaml': `name: demo_cli
environment:
  sdk: "^3.0.0"
`,
    'dart_app/bin/demo_cli.dart': '',
    'dart_app/bin/tool.dart': '',
    'dart_lib/pubspec.yaml': 'name: libonly\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { dart: 3 })
  const flutter = result.suggestions.filter((item) => item.command === 'flutter')
  assert.deepEqual(
    flutter.map((item) => item.options.cwd).sort(),
    ['${workspaceFolder}/flutter_app'],
  )
  assert.ok(flutter.every((item) => item.kind === 'dart' && item.args.join(' ') === 'run'))
  const dart = result.suggestions.filter((item) => item.command === 'dart')
  assert.deepEqual(
    dart.map((item) => [item.command, item.args, item.options.cwd]).sort(),
    [
      ['dart', ['run', 'bin/demo_cli.dart'], '${workspaceFolder}/dart_app'],
      ['dart', ['run', 'bin/tool.dart'], '${workspaceFolder}/dart_app'],
    ].sort(),
  )
})

test('Swift executableTarget 与 executable 产品', async (t) => {
  const root = await workspace(t, {
    'Package.swift': `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "Demo",
  products: [
    .executable(name: "tool", targets: ["tool"]),
    .executable(name: "cli", targets: ["tool"])
  ],
  targets: [
    .executableTarget(
      name: "tool",
      dependencies: []
    ),
    .executableTarget(name: "worker"),
    .target(name: "lib")
  ]
)`,
    'swiftlib/Package.swift': 'let package = Package(name: "Lib", targets: [.target(name: "onlylib")])\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { swift: 3 })
  assert.deepEqual(
    result.suggestions.map((item) => item.args.join(' ')).sort(),
    ['run cli', 'run tool', 'run worker'],
  )
  assert.ok(result.suggestions.every((item) => item.command === 'swift' && item.options.cwd === null))
})

test('Windows 清单名大小写不敏感，其他平台保持敏感', async (t) => {
  const root = await workspace(t, {
    'Package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
    'maven/POM.XML': `<project><build><plugins><plugin>
      <artifactId>spring-boot-maven-plugin</artifactId>
    </plugin></plugins></build></project>`,
    'maven/src/main/java/App.java': '@SpringBootApplication\nclass App {\n  public static void main(String[] args) {}\n}\n',
    'cargo/CARGO.TOML': '[package]\nname = "cargo"\n',
    'cargo/src/main.rs': 'fn main() {}\n',
    'dotnet/App.CSPROJ': `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><OutputType>Exe</OutputType></PropertyGroup>
    </Project>`,
  })
  const result = await scanOk(root)
  if (process.platform !== 'win32') {
    assert.deepEqual(result.suggestions, [])
    return
  }
  assert.deepEqual(result.summary, { node: 1, java: 1, rust: 1, dotnet: 1 })
  assert.equal(result.suggestions.find((item) => item.kind === 'node').source, 'Package.json')
  assert.equal(result.suggestions.find((item) => item.kind === 'java').source, 'maven/POM.XML')
})

test('读取失败只计入 diagnostics 而不标记 truncated', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('需要非 root 的 POSIX 权限语义')
    return
  }
  const root = await workspace(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'a' } }),
    'blocked/package.json': JSON.stringify({ scripts: { dev: 'b' } }),
  })
  const manifestPath = join(root, 'package.json')
  const blockedDir = join(root, 'blocked')
  await chmod(manifestPath, 0o000)
  await chmod(blockedDir, 0o000)
  try {
    const result = await scanProject(root)
    assertProjection(result)
    assert.equal(result.truncated, false)
    assert.deepEqual(result.diagnostics, {
      incompleteEntryProbes: 0,
      unreadableDirs: 1,
      unreadableManifests: 1,
      oversizedManifests: 0,
    })
    assert.deepEqual(result.suggestions, [])
  } finally {
    await chmod(manifestPath, 0o644)
    await chmod(blockedDir, 0o755)
  }
})

test('跳过依赖、产物与隐藏目录且不算截断', async (t) => {
  const packageJson = JSON.stringify({ scripts: { dev: 'vite' } })
  const files = {}
  for (const dir of [
    'node_modules/pkg',
    'dist/pkg',
    'build/pkg',
    'target/pkg',
    'vendor/pkg',
    'deps/pkg',
    'venv/pkg',
    'virtualenv/pkg',
    'site-packages/pkg',
    'dist-packages/pkg',
    '_build/pkg',
    'testdata/pkg',
    'fixtures/pkg',
    '__fixtures__/pkg',
    '.venv/pkg',
    '.idea/pkg',
    '.vscode/pkg',
    '.work/pkg',
    '.hidden/pkg',
    'coverage/pkg',
    'out/pkg',
    'src/node_modules/x',
  ]) {
    files[`${dir}/package.json`] = packageJson
  }
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.deepEqual(result.suggestions, [])
  assert.deepEqual(result.summary, {})
  assert.equal(result.truncated, false)

  const caseRoot = await workspace(t, {
    'Node_Modules/pkg/package.json': packageJson,
    'Dist/pkg/package.json': packageJson,
    'BUILD/pkg/package.json': packageJson,
    'Target/pkg/package.json': packageJson,
    'Vendor/pkg/package.json': packageJson,
    'Out/pkg/package.json': packageJson,
    'Pods/pkg/package.json': packageJson,
    'DerivedData/pkg/package.json': packageJson,
  })
  const caseResult = await scanOk(caseRoot)
  assert.deepEqual(caseResult.suggestions, [])
  assert.equal(caseResult.truncated, false)
})

test('不可读与不存在的工作区返回失败而不抛异常', async (t) => {
  const missing = join(tmpdir(), `dsh-project-scan-missing-${Date.now()}-${Math.random()}`)
  const missingResult = await scanProject(missing)
  assert.deepEqual(
    { ok: missingResult.ok, code: missingResult.code, reasonType: typeof missingResult.reason },
    { ok: false, code: 'workspace/unavailable', reasonType: 'string' },
  )
  assert.equal('suggestions' in missingResult, false)

  const root = await workspace(t, { 'not-dir.txt': 'x' })
  const fileResult = await scanProject(join(root, 'not-dir.txt'))
  assert.equal(fileResult.ok, false)
  assert.equal(fileResult.code, 'workspace/unavailable')

  const emptyPathResult = await scanProject('')
  assert.equal(emptyPathResult.ok, false)
  assert.equal(emptyPathResult.code, 'workspace/unavailable')
})

test('无候选工程的空工作区返回成功空列表', async (t) => {
  const root = await workspace(t)
  const result = await scanOk(root)
  assert.equal(result.workspace, resolve(root))
  assert.deepEqual(result.suggestions, [])
  assert.deepEqual(result.summary, {})
  assert.equal(result.truncated, false)
  assert.deepEqual(result.limits, {
    maxDepth: SCAN_MAX_DEPTH,
    maxProjects: SCAN_MAX_PROJECTS,
    maxSuggestions: SCAN_MAX_SUGGESTIONS,
    maxDirs: SCAN_MAX_DIRS,
    maxManifestBytes: MAX_MANIFEST_BYTES,
  })
})

test('预算耗尽时标记 truncated', async (t) => {
  const root = await workspace(t, {
    'a/package.json': JSON.stringify({ scripts: { dev: 'a' } }),
    'b/package.json': JSON.stringify({ scripts: { dev: 'b' } }),
  })
  const result = await scanOk(root, { maxProjects: 1 })
  assert.equal(result.suggestions.length, 1)
  assert.equal(result.truncated, true)

  const depthRoot = await workspace(t, {
    'a/package.json': JSON.stringify({ scripts: { dev: 'a' } }),
  })
  const depthResult = await scanOk(depthRoot, { maxDepth: 0 })
  assert.deepEqual(depthResult.suggestions, [])
  assert.equal(depthResult.truncated, true)

  const dirRoot = await workspace(t, {
    'a/package.json': JSON.stringify({ scripts: { dev: 'a' } }),
  })
  const dirResult = await scanOk(dirRoot, { maxDirs: 1 })
  assert.deepEqual(dirResult.suggestions, [])
  assert.equal(dirResult.truncated, true)

  const singleRoot = await workspace(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'a', build: 'b' } }),
  })
  const single = await scanOk(singleRoot, { maxProjects: 1 })
  assert.equal(single.suggestions.length, 2)
  assert.equal(single.truncated, false)

  const suggestionsCapped = await scanOk(singleRoot, { maxSuggestions: 1 })
  assert.equal(suggestionsCapped.suggestions.length, 1)
  assert.equal(suggestionsCapped.truncated, true)

  const manifestCapped = await scanOk(singleRoot, { maxManifestBytes: 5 })
  assert.deepEqual(manifestCapped.suggestions, [])
  assert.equal(manifestCapped.truncated, false)
  assert.equal(manifestCapped.diagnostics.oversizedManifests, 1)
})

test('有界并发预读保持 BFS 顺序与结果', async (t) => {
  const topDirs = Array.from(
    { length: SCAN_READ_CONCURRENCY * 2 },
    (_, index) => `d${String(index).padStart(2, '0')}`,
  )
  const files = {
    'package.json': JSON.stringify({ scripts: { root: 'node root.js' } }),
    'd00/nested/package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
  }
  for (const dir of topDirs) {
    files[`${dir}/package.json`] = JSON.stringify({ scripts: { dev: 'vite' } })
  }
  const root = await workspace(t, files)
  const result = await scanOk(root)
  assert.equal(result.truncated, false)
  assert.equal(result.diagnostics.incompleteEntryProbes, 0)
  assert.deepEqual(
    result.suggestions.map((item) => item.options.cwd),
    [
      null,
      ...topDirs.map((dir) => '${workspaceFolder}/' + dir),
      '${workspaceFolder}/d00/nested',
    ],
  )
  assert.equal(result.summary.node, topDirs.length + 2)
})

test('key 稳定且同批 label 不区分大小写去重', async (t) => {
  const root = await workspace(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'a', DEV: 'b' } }),
  })
  const first = await scanOk(root)
  const second = await scanOk(root)
  assert.deepEqual(first.suggestions, second.suggestions)
  assert.equal(first.suggestions.length, 2)
  assert.equal(new Set(first.suggestions.map((item) => item.key)).size, 2)
  const labels = first.suggestions.map((item) => item.label)
  assert.equal(new Set(labels.map((label) => label.toLowerCase())).size, 2)
  assert.ok(labels.includes('Node.js: dev'))
  assert.ok(labels.includes('Node.js: DEV (2)'))
})

test('annotateSuggestions 标注语义已存在并避让名称', () => {
  const rootCwd = null
  const suggestions = [
    {
      key: 'node:package.json:dev',
      kind: 'node',
      label: 'Node.js: dev',
      command: 'pnpm',
      args: ['run', 'dev'],
      options: { cwd: rootCwd, env: {} },
      source: 'package.json',
    },
    {
      key: 'node:package.json:build',
      kind: 'node',
      label: 'Node.js: build',
      command: 'pnpm',
      args: ['run', 'build'],
      options: { cwd: rootCwd, env: {} },
      source: 'package.json',
    },
    {
      key: 'node:package.json:start',
      kind: 'node',
      label: 'Node.js: start',
      command: 'pnpm',
      args: ['run', 'start'],
      options: { cwd: rootCwd, env: {} },
      source: 'package.json',
    },
    {
      key: 'go:api/main.go:main',
      kind: 'go',
      label: 'Go: run . (api)',
      command: 'go',
      args: ['run', '.'],
      options: { cwd: '${workspaceFolder}/api', env: { FOO: 'bar' } },
      source: 'api/main.go',
    },
  ]
  const configs = [
    {
      configId: 'c1',
      label: 'API',
      task: {
        taskLabel: 'API',
        command: 'go',
        args: ['run', '.'],
        options: { cwd: '${workspaceFolder}/api', env: { FOO: 'bar' } },
      },
    },
    {
      configId: 'c2',
      label: 'Node.js: dev',
      task: { taskLabel: 'Node.js: dev', command: 'elsewhere', args: [] },
    },
    {
      configId: 'c3',
      label: 'Node start',
      task: { taskLabel: 'Node start', command: 'pnpm', args: ['run', 'start'] },
    },
  ]
  const tasks = [{ label: 'NODE.JS: BUILD' }]
  const annotated = annotateSuggestions({ suggestions, configs, tasks })
  assert.equal(annotated.length, 4)
  const map = byKey(annotated)

  const existing = map.get('go:api/main.go:main')
  assert.equal(existing.existing, true)
  assert.equal(existing.selected, false)
  assert.equal(existing.existingConfigId, 'c1')
  assert.equal(existing.existingLabel, 'API')
  assert.equal(existing.label, 'Go: run . (api)')

  const configConflict = map.get('node:package.json:dev')
  assert.equal(configConflict.existing, false)
  assert.equal(configConflict.selected, true)
  assert.equal(configConflict.label, 'Node.js: dev 副本')

  const taskConflict = map.get('node:package.json:build')
  assert.equal(taskConflict.existing, false)
  assert.equal(taskConflict.selected, true)
  assert.equal(taskConflict.label, 'Node.js: build 副本')

  const defaultCwdExisting = map.get('node:package.json:start')
  assert.equal(defaultCwdExisting.existing, true)
  assert.equal(defaultCwdExisting.selected, false)
  assert.equal(defaultCwdExisting.existingConfigId, 'c3')
  assert.equal(defaultCwdExisting.existingLabel, 'Node start')
  assert.equal(defaultCwdExisting.label, 'Node.js: start')
})

test('annotateSuggestions 处理同批重名且不丢建议', () => {
  const make = (key) => ({
    key,
    kind: 'node',
    label: 'Node.js: dev',
    command: 'node',
    args: ['a.js'],
    options: { cwd: null, env: {} },
    source: 'package.json',
  })
  const annotated = annotateSuggestions({
    suggestions: [make('one'), make('two'), make('three')],
    configs: [],
    tasks: null,
  })
  assert.equal(annotated.length, 3)
  assert.deepEqual(
    annotated.map((item) => item.label),
    ['Node.js: dev', 'Node.js: dev 副本', 'Node.js: dev 副本 2'],
  )
  assert.ok(annotated.every((item) => item.existing === false && item.selected === true))
})
