import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
} from '../src/lib/project-scan.mjs'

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

function assertProjection(result) {
  assert.equal(result.ok, true)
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
    'maven-aggregator/pom.xml': `<project>
      <packaging>pom</packaging>
      <build><plugins><plugin>
        <artifactId>spring-boot-maven-plugin</artifactId>
      </plugin></plugins></build>
    </project>`,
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

test('Ruby on Rails 需要 Gemfile 与 config/application.rb', async (t) => {
  const root = await workspace(t, {
    'railsapp/Gemfile': 'source "https://rubygems.org"\n',
    'railsapp/config/application.rb': 'module App; end\n',
    'gemlib/Gemfile': 'source "https://rubygems.org"\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { ruby: 1 })
  const [suggestion] = result.suggestions
  assert.equal(suggestion.command, 'bundle')
  assert.deepEqual(suggestion.args, ['exec', 'rails', 'server'])
  assert.equal(suggestion.options.cwd, '${workspaceFolder}/railsapp')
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

test('Scala sbt 需要源码目录', async (t) => {
  const root = await workspace(t, {
    'build.sbt': 'name := "app"\n',
    'src/main/scala/Main.scala': 'object Main\n',
    'notrun/build.sbt': 'name := "other"\n',
  })
  const result = await scanOk(root)
  assert.deepEqual(result.summary, { scala: 1 })
  const [suggestion] = result.suggestions
  assert.equal(suggestion.command, 'sbt')
  assert.deepEqual(suggestion.args, ['run'])
  assert.equal(suggestion.options.cwd, null)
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
  assert.equal(manifestCapped.truncated, true)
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
  assert.ok(labels.includes('Node.js: dev (.)'))
  assert.ok(labels.includes('Node.js: DEV (.) (2)'))
})

test('annotateSuggestions 标注语义已存在并避让名称', () => {
  const rootCwd = null
  const suggestions = [
    {
      key: 'node:package.json:dev',
      kind: 'node',
      label: 'Node.js: dev (.)',
      command: 'pnpm',
      args: ['run', 'dev'],
      options: { cwd: rootCwd, env: {} },
      source: 'package.json',
    },
    {
      key: 'node:package.json:build',
      kind: 'node',
      label: 'Node.js: build (.)',
      command: 'pnpm',
      args: ['run', 'build'],
      options: { cwd: rootCwd, env: {} },
      source: 'package.json',
    },
    {
      key: 'node:package.json:start',
      kind: 'node',
      label: 'Node.js: start (.)',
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
      label: 'Node.js: dev (.)',
      task: { taskLabel: 'Node.js: dev (.)', command: 'elsewhere', args: [] },
    },
    {
      configId: 'c3',
      label: 'Node start',
      task: { taskLabel: 'Node start', command: 'pnpm', args: ['run', 'start'] },
    },
  ]
  const tasks = [{ label: 'NODE.JS: BUILD (.)' }]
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
  assert.equal(configConflict.label, 'Node.js: dev (.) 副本')

  const taskConflict = map.get('node:package.json:build')
  assert.equal(taskConflict.existing, false)
  assert.equal(taskConflict.selected, true)
  assert.equal(taskConflict.label, 'Node.js: build (.) 副本')

  const defaultCwdExisting = map.get('node:package.json:start')
  assert.equal(defaultCwdExisting.existing, true)
  assert.equal(defaultCwdExisting.selected, false)
  assert.equal(defaultCwdExisting.existingConfigId, 'c3')
  assert.equal(defaultCwdExisting.existingLabel, 'Node start')
  assert.equal(defaultCwdExisting.label, 'Node.js: start (.)')
})

test('annotateSuggestions 处理同批重名且不丢建议', () => {
  const make = (key) => ({
    key,
    kind: 'node',
    label: 'Node.js: dev (.)',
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
    ['Node.js: dev (.)', 'Node.js: dev (.) 副本', 'Node.js: dev (.) 副本 2'],
  )
  assert.ok(annotated.every((item) => item.existing === false && item.selected === true))
})
