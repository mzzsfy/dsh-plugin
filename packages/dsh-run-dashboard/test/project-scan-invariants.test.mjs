import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  annotateSuggestions,
  MAX_MANIFEST_BYTES,
  scanProject,
  SCAN_MAX_DEPTH,
  SCAN_MAX_DIRS,
  SCAN_MAX_PROJECTS,
  SCAN_MAX_SUGGESTIONS,
} from '../src/lib/project-scan.mjs'
import { semanticKeyOf, semanticKeyOfConfig } from '../src/lib/config-task.mjs'

const WORKSPACE_FOLDER = '${workspaceFolder}'
const IS_WIN32 = process.platform === 'win32'

// 固定种子:同一份种子每次生成同一批夹具
const FUZZ_SEED = 0x5ca9f00d
const FUZZ_WORKSPACES = 20

const DEFAULT_LIMITS = {
  maxDepth: SCAN_MAX_DEPTH,
  maxProjects: SCAN_MAX_PROJECTS,
  maxSuggestions: SCAN_MAX_SUGGESTIONS,
  maxDirs: SCAN_MAX_DIRS,
  maxManifestBytes: MAX_MANIFEST_BYTES,
}

// 主入口探测的独立预算,与扫描器内部口径一致
const JAVA_MAIN_SCAN_FILES = 2000
const JAVA_MAIN_SCAN_BYTES = 1024 * 1024
const DOTNET_IMPORT_SCAN_FILES = 200

const KINDS = new Set([
  'node',
  'deno',
  'python',
  'go',
  'rust',
  'java',
  'dotnet',
  'php',
  'ruby',
  'elixir',
  'scala',
  'dart',
  'swift',
])

const SKIP_DIRS = [
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  'venv',
  'fixtures',
  '.hidden',
]

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const chance = (rng, probability) => rng() < probability
const at = (dir, rel) => (dir === '' ? rel : `${dir}/${rel}`)

function shuffled(rng, list) {
  const copy = [...list]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(rng() * (index + 1))
    ;[copy[index], copy[other]] = [copy[other], copy[index]]
  }
  return copy
}

function splitRel(rel) {
  return rel === '' ? [] : rel.split('/')
}

async function createWorkspace(t, files = {}, dirs = []) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-scan-invariants-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const rel of dirs) {
    await mkdir(join(root, ...splitRel(rel)), { recursive: true })
  }
  await writeTree(root, files)
  return root
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, ...splitRel(rel))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
}

// 记录目录树:路径、类型、符号链接目标与文件内容摘要,用于证明扫描前后一致
async function snapshotTree(root) {
  const entries = []
  const visit = async (abs, rel) => {
    const children = await readdir(abs, { withFileTypes: true })
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const child of children) {
      const childRel = rel === '' ? child.name : `${rel}/${child.name}`
      const childAbs = join(abs, child.name)
      if (child.isSymbolicLink()) {
        let target = '<readlink-failed>'
        try {
          target = await readlink(childAbs)
        } catch {
          target = '<readlink-failed>'
        }
        entries.push(`L:${childRel}:${target}`)
        continue
      }
      if (child.isDirectory()) {
        entries.push(`D:${childRel}`)
        await visit(childAbs, childRel)
        continue
      }
      if (child.isFile()) {
        const content = await readFile(childAbs)
        const digest = createHash('sha256').update(content).digest('hex')
        entries.push(`F:${childRel}:${content.length}:${digest}`)
      }
    }
  }
  await visit(root, '')
  return entries
}

const canonicalForCompare = (value) => (IS_WIN32 ? value.toLowerCase() : value)

function isInside(rootReal, targetReal) {
  const base = canonicalForCompare(rootReal)
  const target = canonicalForCompare(targetReal)
  return target === base || target.startsWith(`${base}${sep}`)
}

function assertRelativeSegments(value, label) {
  assert.equal(typeof value, 'string', `${label} 应为字符串`)
  assert.notEqual(value, '', `${label} 不应为空`)
  assert.equal(isAbsolute(value), false, `${label} 不应为绝对路径: ${value}`)
  assert.equal(value.includes('\\'), false, `${label} 不应含反斜杠: ${value}`)
  for (const segment of value.split('/')) {
    assert.notEqual(segment, '', `${label} 不应含空段: ${value}`)
    assert.notEqual(segment, '.', `${label} 不应含 . 段: ${value}`)
    assert.notEqual(segment, '..', `${label} 不应含 .. 段: ${value}`)
  }
}

// 扫描结果的结构不变量;rootReal 用于约束解析后的真实路径仍在工作区内
async function assertScanInvariants(result, root, options = {}) {
  const rootReal = await realpath(root)
  assert.equal(result.ok, true, `扫描应成功: ${JSON.stringify(result)}`)
  assert.equal(result.workspace, resolve(root))
  assert.equal(typeof result.truncated, 'boolean')
  assert.deepEqual(Object.keys(result.diagnostics).sort(), [
    'incompleteEntryProbes',
    'oversizedManifests',
    'unreadableDirs',
    'unreadableManifests',
  ])
  for (const count of Object.values(result.diagnostics)) {
    assert.ok(Number.isInteger(count) && count >= 0, `diagnostics 非法: ${count}`)
  }
  assert.deepEqual(result.limits, { ...DEFAULT_LIMITS, ...options })
  assert.ok(result.suggestions.length <= result.limits.maxSuggestions)
  assert.ok(Number.isInteger(result.limits.maxDirs) && result.limits.maxDirs >= 0)

  const keys = new Set()
  const labels = new Set()
  const cwds = new Set()
  const sourceDirs = new Set()
  const summary = {}
  for (const suggestion of result.suggestions) {
    assert.equal(typeof suggestion.key, 'string')
    assert.ok(suggestion.key.startsWith(`${suggestion.kind}:${suggestion.source}:`))
    assert.equal(keys.has(suggestion.key), false, `重复 key: ${suggestion.key}`)
    keys.add(suggestion.key)

    assert.ok(KINDS.has(suggestion.kind), `未知 kind: ${suggestion.kind}`)
    summary[suggestion.kind] = (summary[suggestion.kind] ?? 0) + 1

    assert.equal(typeof suggestion.label, 'string')
    assert.ok(suggestion.label.trim() !== '', 'label 不应为空')
    const labelKey = suggestion.label.trim().toLowerCase()
    assert.equal(labels.has(labelKey), false, `label 忽略大小写重复: ${suggestion.label}`)
    labels.add(labelKey)

    assert.equal(typeof suggestion.command, 'string')
    assert.ok(suggestion.command.trim() !== '', 'command 不应为空')
    assert.ok(Array.isArray(suggestion.args), 'args 应为数组')
    for (const arg of suggestion.args) assert.equal(typeof arg, 'string', 'args 应全为字符串')

    assert.ok(
      suggestion.options !== null
        && typeof suggestion.options === 'object'
        && !Array.isArray(suggestion.options),
      'options 应为对象',
    )
    assert.ok(
      suggestion.options.env !== null
        && typeof suggestion.options.env === 'object'
        && !Array.isArray(suggestion.options.env),
      'options.env 应为对象',
    )

    const { cwd } = suggestion.options
    cwds.add(cwd)
    if (cwd !== null) {
      assert.equal(typeof cwd, 'string')
      assert.ok(cwd.startsWith(`${WORKSPACE_FOLDER}/`), `cwd 不是工作区投影: ${cwd}`)
      const relCwd = cwd.slice(WORKSPACE_FOLDER.length + 1)
      assertRelativeSegments(relCwd, 'cwd')
      assert.ok(
        suggestion.source === relCwd || suggestion.source.startsWith(`${relCwd}/`),
        `cwd 不是 source 的祖先目录: ${cwd} / ${suggestion.source}`,
      )
      const cwdAbs = resolve(root, ...relCwd.split('/'))
      const info = await lstat(cwdAbs)
      assert.equal(info.isDirectory(), true, `cwd 不存在或不是目录: ${cwd}`)
      assert.ok(isInside(rootReal, await realpath(cwdAbs)), `cwd 越界: ${cwd}`)
    }

    assertRelativeSegments(suggestion.source, 'source')
    sourceDirs.add(suggestion.source.includes('/') ? suggestion.source.slice(0, suggestion.source.lastIndexOf('/')) : '')
    const sourceAbs = resolve(root, ...suggestion.source.split('/'))
    const sourceInfo = await lstat(sourceAbs)
    assert.equal(sourceInfo.isFile(), true, `source 对应文件不存在: ${suggestion.source}`)
    assert.ok(isInside(rootReal, await realpath(sourceAbs)), `source 越界: ${suggestion.source}`)
  }
  assert.deepEqual(result.summary, summary)

  // 每个 cwd 都来自一个已访问目录,受目录预算约束
  assert.ok(cwds.size <= result.limits.maxDirs, `cwd 数量 ${cwds.size} 超过 maxDirs ${result.limits.maxDirs}`)
  assert.ok(
    sourceDirs.size <= result.limits.maxDirs,
    `source 目录数 ${sourceDirs.size} 超过 maxDirs ${result.limits.maxDirs}`,
  )
  if (result.limits.maxProjects === 0) {
    assert.deepEqual(result.suggestions, [], 'maxProjects=0 时不应产生建议')
  }
}

function makeRandomFiles(rng) {
  const files = {}
  const dirs = ['']
  const names = ['app', 'svc', 'pkg', 'web', 'api', 'core', 'tool', 'nested', 'Alpha']
  const dirCount = 2 + Math.floor(rng() * 4)
  for (let index = 0; index < dirCount; index += 1) {
    const name = pick(rng, names)
    let rel = name
    if (chance(rng, 0.4) && dirs.length > 0) rel = at(pick(rng, dirs), name)
    if (dirs.includes(rel)) continue
    dirs.push(rel)
  }

  const families = [
    addNode,
    addDeno,
    addPython,
    addGo,
    addRust,
    addMaven,
    addGradle,
    addDotnet,
    addComposer,
    addRuby,
    addElixir,
    addScala,
    addDart,
    addSwift,
  ]
  for (const dir of dirs) {
    if (dir === '' && !chance(rng, 0.7)) continue
    if (dir !== '' && !chance(rng, 0.9)) continue
    const count = 1 + Math.floor(rng() * 3)
    for (const family of shuffled(rng, families).slice(0, count)) family(rng, dir, files)
  }

  if (chance(rng, 0.4)) {
    const skipped = pick(rng, SKIP_DIRS)
    const marker = pick(rng, ['package.json', 'pom.xml', 'go.mod'])
    files[at(skipped, marker)] = marker === 'package.json'
      ? JSON.stringify({ scripts: { dev: 'x' } })
      : marker === 'pom.xml'
        ? '<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>'
        : 'module example.com/skip\n'
  }
  return files
}

const MALFORMED_JSON = [
  '{"scripts": {"dev": "x"',
  '{"scripts": []}',
  '{"scripts": "not-object"}',
  'not json at all',
  '[]',
  'null',
  '{"scripts":{"dev":1,"build":null}}',
  '\uFEFF{"scripts":{"dev":"bom"}}',
  '{"packageManager": 7, "scripts": {"dev": "x"}}',
  '{"scripts":{"__proto__":"x"}}',
]
const MALFORMED_TOML = [
  '[project\nname = "demo"',
  '[project.scripts]\ndemo = "demo.cli:main',
  '[project.scripts]\n"demo" = "demo.cli:main\n',
  '[[bin]]\nname = "x"\npath = "src/bin/x.rs',
  '[[bin]]\nname = 5\npath = ["x"]\n[package',
  '\0[project]\0',
]
const MALFORMED_XML = [
  '<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin',
  '<project><parent><relativePath>../pom.xml',
  '<project><modules><module>a</module>',
  '<project><!-- unterminated comment',
  '<Project Sdk="Microsoft.NET.Sdk',
  '<Project><PropertyGroup><OutputType>Exe',
  '<project><packaging> </packaging></project>',
]
const MALFORMED_GRADLE = [
  "plugins { id 'org.springframework.boot' version '3.2.0'",
  "subprojects { apply plugin: 'org.springframework.boot'",
  "project(':app') {\n apply plugin: 'application'",
  'include ":app",\n "service:api"',
  'include(":app"',
  '/* unterminated comment',
  'plugins { id("application") }\napplication { mainClass.set("com.x.App"',
]
const MALFORMED_SWIFT = [
  '.executable(name: "tool"',
  'executableTarget(name: "tool"',
  'executableTarget(',
  'let package = Package(name: "x", targets: [.executableTarget(name: "x"',
]

function addNode(rng, dir, files) {
  const scripts = {}
  const names = ['dev', 'build', 'start', 'test', 'serve', 'lint', 'DEV', 'predev']
  const count = 1 + Math.floor(rng() * 4)
  for (let index = 0; index < count; index += 1) scripts[pick(rng, names)] = 'echo x'
  let text
  if (chance(rng, 0.2)) {
    text = pick(rng, MALFORMED_JSON)
  } else {
    const doc = { scripts }
    if (chance(rng, 0.3)) doc.packageManager = pick(rng, ['pnpm@9.0.0', 'yarn@4.0.0', 'bun@1.1.0', 'deno@2'])
    if (chance(rng, 0.15)) doc.scripts = pick(rng, [[], 'not-object', null, { dev: 5 }])
    text = JSON.stringify(doc)
  }
  files[at(dir, 'package.json')] = text
  if (chance(rng, 0.4)) {
    files[at(dir, pick(rng, ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'bun.lock']))] = ''
  }
}

function addDeno(rng, dir, files) {
  const name = chance(rng, 0.5) ? 'deno.json' : 'deno.jsonc'
  let text
  if (chance(rng, 0.25)) {
    text = '{\n  // 注释\n  "tasks": { "start": "deno run main.ts"\n'
  } else if (name === 'deno.jsonc') {
    text = '{\n  // 注释\n  "tasks": {\n    "start": "deno run main.ts",\n    "check": "deno check .",\n  },\n}'
  } else {
    text = JSON.stringify({ tasks: { start: 'deno run main.ts', check: 'deno check .' } })
  }
  files[at(dir, name)] = text
}

function addPython(rng, dir, files) {
  const marker = pick(rng, ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile'])
  if (marker === 'pyproject.toml') {
    files[at(dir, marker)] = chance(rng, 0.35)
      ? pick(rng, MALFORMED_TOML)
      : '[project]\nname = "demo"\n[project.scripts]\ndemo = "demo.cli:main"\n'
  } else if (marker === 'setup.py') {
    files[at(dir, marker)] = chance(rng, 0.3)
      ? "setup(entry_points={'console_scripts': [unterminated"
      : "from setuptools import setup\nsetup(entry_points={'console_scripts': ['legacy=demo.cli:main']})\n"
  } else if (marker === 'setup.cfg') {
    files[at(dir, marker)] = chance(rng, 0.3)
      ? '[options.entry_points]\nconsole_scripts =\n    = broken\n'
      : '[options.entry_points]\nconsole_scripts =\n    configured = demo.cli:main\n'
  } else {
    files[at(dir, marker)] = marker === 'Pipfile' ? '[packages]\n' : ''
  }
  if (chance(rng, 0.7)) files[at(dir, '__main__.py')] = ''
  if (chance(rng, 0.5)) files[at(dir, 'pkg/__main__.py')] = ''
  if (chance(rng, 0.3)) files[at(dir, 'src/tool/__main__.py')] = ''
  if (chance(rng, 0.3)) {
    files[at(dir, 'manage.py')] = chance(rng, 0.5)
      ? 'from django.core.management import execute_from_command_line\n'
      : 'import argparse\n'
  }
}

function addGo(rng, dir, files) {
  files[at(dir, 'go.mod')] = 'module example.com/demo\n\ngo 1.22\n'
  if (chance(rng, 0.8)) {
    files[at(dir, 'main.go')] = chance(rng, 0.2)
      ? '//go:build ignore\n\npackage main\nfunc main() {}\n'
      : 'package main\nfunc main() {}\n'
  }
  if (chance(rng, 0.5)) {
    files[at(dir, `cmd/${pick(rng, ['api', 'web', 'worker'])}/main.go`)] = 'package main\nfunc main() {}\n'
  }
  if (chance(rng, 0.3)) {
    files[at(dir, 'lib/tool.go')] = 'package lib\n'
  }
}

function addRust(rng, dir, files) {
  let manifest = '[package]\nname = "demo"\nversion = "0.1.0"\n'
  if (chance(rng, 0.3)) {
    manifest += `\n[[bin]]\nname = "custom"\npath = "${
      chance(rng, 0.5) ? 'src/tools/custom.rs' : '../../escape.rs'
    }"\n`
  }
  if (chance(rng, 0.25)) {
    manifest = pick(rng, MALFORMED_TOML)
  }
  files[at(dir, 'Cargo.toml')] = manifest
  if (chance(rng, 0.7)) files[at(dir, 'src/main.rs')] = 'fn main() {}\n'
  if (chance(rng, 0.4)) files[at(dir, `src/bin/${pick(rng, ['tool', 'worker'])}.rs`)] = 'fn main() {}\n'
  if (chance(rng, 0.2)) files[at(dir, 'src/bin/dirbin/main.rs')] = 'fn main() {}\n'
}

const JAVA_MAIN = 'public class App { public static void main(String[] args) {} }\n'
const SPRING_BOOT_POM =
  '<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>'
const DOTNET_SDK_PROJECT = '<Project Sdk="Microsoft.NET.Sdk"></Project>'
const DOTNET_EXE_PROPS = '<Project><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>'

function javaMainOrFake(rng) {
  const roll = rng()
  if (roll < 0.125) {
    return 'class Fake {\n  String main = "public static void main(String[] args) {}";\n}\n'
  }
  if (roll < 0.25) {
    return 'class Fake {\n  // public static void main(String[] args) {}\n  /* static void main(String[] args) {} */\n}\n'
  }
  return JAVA_MAIN
}

function addMaven(rng, dir, files) {
  const execPlugin = (mainClass) => `<plugin>
    <groupId>org.codehaus.mojo</groupId>
    <artifactId>exec-maven-plugin</artifactId>
    <version>3.1.0</version>
    <configuration><mainClass>${mainClass}</mainClass></configuration>
  </plugin>`
  const springPlugin = '<plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin>'
  const variants = [
    '<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>',
    '<project><packaging>pom</packaging><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>',
    '<project><build><pluginManagement><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></pluginManagement></build></project>',
    '<project></project>',
    '<project><parent><relativePath>../../outside/pom.xml</relativePath></parent></project>',
  ]
  if (chance(rng, 0.3)) {
    files[at(dir, 'pom.xml')] = pick(rng, MALFORMED_XML)
  } else {
    const roll = rng()
    let pom
    if (roll < 0.2) {
      pom = `<project><build><plugins>${execPlugin('com.example.App')}</plugins></build></project>`
    } else if (roll < 0.3) {
      pom = `<project><build><plugins>${execPlugin('com.example.App; echo x')}</plugins></build></project>`
    } else if (roll < 0.4) {
      pom = `<project><build><pluginManagement><plugins>${execPlugin('com.example.App')}</plugins></pluginManagement></build></project>`
    } else if (roll < 0.5) {
      pom = `<project><profiles><profile><build><plugins>${execPlugin('com.example.App')}</plugins></build></profile></profiles></project>`
    } else if (roll < 0.55) {
      pom = `<project><profiles><profile><build><plugins>${springPlugin}</plugins></build></profile></profiles></project>`
    } else {
      pom = pick(rng, variants)
    }
    files[at(dir, 'pom.xml')] = pom
  }
  if (chance(rng, 0.8)) files[at(dir, 'src/main/java/App.java')] = javaMainOrFake(rng)
}

function addGradle(rng, dir, files) {
  const variants = [
    "plugins { id 'org.springframework.boot' version '3.2.0' }",
    "plugins { id 'application' }\napplication { mainClass = 'com.example.App' }",
    "project(':app') {\n  apply plugin: 'org.springframework.boot'\n}",
    "subprojects { apply plugin: 'org.springframework.boot' }",
    "plugins { id 'java' }",
  ]
  const name = chance(rng, 0.3) ? 'build.gradle.kts' : 'build.gradle'
  files[at(dir, name)] = chance(rng, 0.3) ? pick(rng, MALFORMED_GRADLE) : pick(rng, variants)
  if (chance(rng, 0.6)) {
    let settings = "rootProject.name = 'multi'\ninclude ':app'\n"
    let settingsName = chance(rng, 0.2) ? 'settings.gradle.kts' : 'settings.gradle'
    const roll = rng()
    if (roll < 0.2) {
      settings = pick(rng, MALFORMED_GRADLE)
    } else if (roll < 0.35) {
      settings = "include ':app', ':service:api'\n"
    } else if (roll < 0.45) {
      settings = "include ':../outside'\n"
    } else if (roll < 0.75) {
      settingsName = 'settings.gradle'
      const moduleDir = 'modules/svc'
      settings = chance(rng, 0.5)
        ? `def svcName = 'svc'\ndef svcDir = '${moduleDir}'\ninclude svcName\nproject(':svc').projectDir = file(svcDir)\n`
        : `def svcName = 'svc'\ninclude ':svc'\nproject(':svc') {\n  projectDir = file('${moduleDir}')\n}\n`
      files[at(dir, `${moduleDir}/build.gradle`)] = "plugins { id 'org.springframework.boot' version '3.2.0' }"
      files[at(dir, `${moduleDir}/src/main/java/App.java`)] = javaMainOrFake(rng)
    }
    files[at(dir, settingsName)] = settings
  }
  if (chance(rng, 0.8)) files[at(dir, 'src/main/java/App.java')] = javaMainOrFake(rng)
}

function addDotnet(rng, dir, files) {
  const contents = [
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>',
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Library</OutputType></PropertyGroup></Project>',
    '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
    '<Project Sdk="Microsoft.NET.Sdk.Worker"></Project>',
  ]
  const outputTypeProps = '<Project><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>'
  const name = pick(rng, ['App.csproj', 'Web.fsproj', 'Win.vbproj', 'App.CSPROJ'])
  files[at(dir, name)] = chance(rng, 0.3) ? pick(rng, MALFORMED_XML) : pick(rng, contents)
  if (chance(rng, 0.35)) {
    if (chance(rng, 0.3)) {
      files[at(dir, 'Directory.Build.props')] = pick(rng, MALFORMED_XML)
    } else {
      const roll = rng()
      if (roll < 0.3) {
        files[at(dir, 'shared/Common.props')] = outputTypeProps
        files[at(dir, 'Directory.Build.props')] =
          '<Project><Import Project="$(MSBuildThisFileDirectory)shared/Common.props" /></Project>'
      } else if (roll < 0.55) {
        files[at(dir, 'props/a.props')] = '<Project><Import Project="b.props" /></Project>'
        files[at(dir, 'props/b.props')] = outputTypeProps
        files[at(dir, 'Directory.Build.props')] = '<Project><Import Project="props/a.props" /></Project>'
      } else if (roll < 0.7) {
        files[at(dir, 'props/a.props')] = '<Project><Import Project="../Directory.Build.props" /></Project>'
        files[at(dir, 'Directory.Build.props')] = '<Project><Import Project="props/a.props" /></Project>'
      } else if (roll < 0.85) {
        files[at(dir, 'Directory.Build.props')] =
          '<Project><Import Project="../outside/Type.props" /></Project>'
      } else {
        files[at(dir, 'Directory.Build.props')] = outputTypeProps
      }
    }
  }
  if (chance(rng, 0.3)) {
    files[at(dir, 'nested/App.csproj')] = '<Project Sdk="Microsoft.NET.Sdk"></Project>'
  }
}

function addComposer(rng, dir, files) {
  const scripts = { test: 'phpunit', build: 'echo build', 'pre-install-cmd': 'echo pre', 'pre-deploy': 'echo deploy' }
  const doc = { scripts }
  let text
  if (chance(rng, 0.25)) text = pick(rng, MALFORMED_JSON)
  else {
    if (chance(rng, 0.2)) doc.scripts = []
    text = JSON.stringify(doc)
  }
  files[at(dir, 'composer.json')] = text
  if (chance(rng, 0.4)) files[at(dir, 'artisan')] = '#!/usr/bin/env php\n'
}

function addRuby(rng, dir, files) {
  files[at(dir, 'Gemfile')] = 'source "https://rubygems.org"\n'
  if (chance(rng, 0.5)) files[at(dir, 'config/application.rb')] = 'module App; end\n'
  if (chance(rng, 0.6)) files[at(dir, 'config.ru')] = 'run App\n'
}

function addElixir(rng, dir, files) {
  files[at(dir, 'mix.exs')] =
    'defmodule Demo.MixProject do\n  use Mix.Project\n  def application do\n    [extra_applications: [:logger]]\n  end\n  defp deps, do: [{:phoenix, "~> 1.7"}]\nend\n'
  if (chance(rng, 0.7)) files[at(dir, 'config/config.exs')] = 'import Config\n'
  if (chance(rng, 0.7)) files[at(dir, 'lib/demo_web/endpoint.ex')] = ''
}

function addScala(rng, dir, files) {
  if (chance(rng, 0.5)) {
    let manifest = `name := "multi"
lazy val core = project.in(file("modules/core"))
val empty = Project("empty", file("modules/empty"))
`
    if (chance(rng, 0.5)) {
      manifest += 'lazy val annotated = project.in(file("modules/annotated"))\n'
      files[at(dir, 'modules/annotated/src/main/scala/Run.scala')] = '@main def run(): Unit = ()\n'
    }
    if (chance(rng, 0.4)) {
      manifest += 'val jvm = project.in(file("modules/jvm"))\n'
      files[at(dir, 'modules/jvm/src/main/java/Main.java')] = javaMainOrFake(rng)
    }
    files[at(dir, 'build.sbt')] = manifest
    files[at(dir, 'modules/core/src/main/scala/Main.scala')] = chance(rng, 0.7)
      ? 'object Main { def main(args: Array[String]): Unit = {} }\n'
      : 'object Main\n'
    files[at(dir, 'modules/empty/src/main/scala/Lib.scala')] = 'object Lib\n'
  } else {
    files[at(dir, 'build.sbt')] = 'name := "demo"\n'
    if (chance(rng, 0.6)) {
      files[at(dir, 'src/main/scala/Main.scala')] = chance(rng, 0.5)
        ? 'object Main { def main(args: Array[String]): Unit = {} }\n'
        : 'object Main\n'
    } else if (chance(rng, 0.5)) {
      files[at(dir, 'src/main/java/Main.java')] = javaMainOrFake(rng)
    }
  }
}

function addDart(rng, dir, files) {
  if (chance(rng, 0.5)) {
    files[at(dir, 'pubspec.yaml')] = 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n'
    if (chance(rng, 0.8)) files[at(dir, 'lib/main.dart')] = ''
  } else {
    files[at(dir, 'pubspec.yaml')] = 'name: demo_cli\nenvironment:\n  sdk: "^3.0.0"\n'
    if (chance(rng, 0.7)) files[at(dir, `bin/${pick(rng, ['demo_cli', 'tool'])}.dart`)] = ''
  }
}

function addSwift(rng, dir, files) {
  let text = `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
  name: "Demo",
  products: [.executable(name: "tool", targets: ["tool"])],
  targets: [.executableTarget(name: "tool"), .target(name: "lib")]
)`
  if (chance(rng, 0.3)) text = pick(rng, MALFORMED_SWIFT)
  files[at(dir, 'Package.swift')] = text
}

test('随机工作区夹具:扫描输出不变量与只读性', async (t) => {
  const rng = mulberry32(FUZZ_SEED)
  for (let index = 0; index < FUZZ_WORKSPACES; index += 1) {
    const files = makeRandomFiles(rng)
    const useDefaults = index % 6 === 0
    const options = useDefaults
      ? {}
      : {
          maxDepth: 1 + Math.floor(rng() * 4),
          maxProjects: 1 + Math.floor(rng() * 4),
          maxSuggestions: 1 + Math.floor(rng() * 8),
          maxDirs: 1 + Math.floor(rng() * 12),
          maxManifestBytes: pick(rng, [128, 512, 2048, 65536]),
        }
    const root = await createWorkspace(t, files)
    const before = await snapshotTree(root)
    const first = await scanProject(root, options)
    await assertScanInvariants(first, root, options)
    assert.deepEqual(await snapshotTree(root), before, `第 ${index} 个夹具扫描后发生变化`)

    const second = await scanProject(root, options)
    assert.deepEqual(second, first, `第 ${index} 个夹具重复扫描结果不一致`)
    assert.deepEqual(await snapshotTree(root), before, `第 ${index} 个夹具重复扫描后发生变化`)

    for (const source of first.suggestions.map((item) => item.source)) {
      for (const skipped of SKIP_DIRS) {
        assert.equal(source === skipped || source.startsWith(`${skipped}/`), false)
      }
    }
  }
})

test('malformed 清单文本不抛异常并保持结构不变量', async (t) => {
  const files = {
    'bad-json/package.json': '{"scripts": {"dev": "x"',
    'bad-array/package.json': '{"scripts": []}',
    'bad-deno/deno.jsonc': '{\n  // 注释\n  "tasks": { "start": "deno run main.ts"\n',
    'bad-bom/package.json': '\uFEFF{"scripts":{"dev":"bom"}}',
    'bad-pyproject/pyproject.toml': '[project\nname = "demo"',
    'bad-cargo/Cargo.toml': '[[bin]]\nname = "x"\npath = "src/bin/x.rs',
    'bad-cargo2/Cargo.toml': '[[bin]]\nname = 5\npath = ["x"]\n[package',
    'bad-pom/pom.xml': '<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin',
    'bad-pom2/pom.xml': '<project><parent><relativePath>../pom.xml',
    'bad-pom3/pom.xml': '<project><modules><module>a</module>',
    'bad-csproj/App.csproj': '<Project Sdk="Microsoft.NET.Sdk',
    'bad-props/Directory.Build.props': '<Project><PropertyGroup><OutputType>Exe',
    'bad-gradle/build.gradle': "plugins { id 'org.springframework.boot' version '3.2.0'",
    'bad-gradle2/build.gradle': "project(':app') {\n  apply plugin: 'application'",
    'bad-settings/settings.gradle': "include ':app',\n  ':service:api'",
    'bad-settings2/settings.gradle': 'include(":app"',
    'bad-comment/build.gradle': '/* unterminated comment',
    'bad-swift/Package.swift': '.executableTarget(name: "tool"',
    'bad-swift2/Package.swift': 'let package = Package(name: "x", targets: [.executableTarget(',
    'bad-setup/setup.py': "setup(entry_points={'console_scripts': [unterminated",
    'bad-setupcfg/setup.cfg': '[options.entry_points]\nconsole_scripts =\n    = broken\n',
    'bad-pubspec/pubspec.yaml': 'name: demo\ndependencies:\n  flutter:\n',
    'bad-mix/mix.exs': 'defmodule X do\n  def application do\n  end\n  phoenix\n',
    'bad-null/package.json': '{"scripts":{"dev":1,"build":null}}',
    'bad-xml/pom.xml': '<project>\u0000\u0001<',
    'bad-props-import/Directory.Build.props': '<Project><Import Project="',
    'bad-maven-exec/pom.xml':
      '<project><build><plugins><plugin><artifactId>exec-maven-plugin</artifactId><configuration><mainClass>com.example.App',
    'bad-sbt/build.sbt': 'lazy val x = project.in(file("a")\n',
    'bad-settings-vars/settings.gradle':
      "def x = 'a\ninclude x\nproject(':x') {\n  projectDir = file('\n",
  }
  files['bad-pom/src/main/java/App.java'] = JAVA_MAIN
  files['bad-gradle/src/main/java/App.java'] = JAVA_MAIN
  const root = await createWorkspace(t, files)
  const before = await snapshotTree(root)
  const result = await scanProject(root)
  await assertScanInvariants(result, root)
  assert.deepEqual(await snapshotTree(root), before)
})

test('预算覆盖字段生效且不超过上限', async (t) => {
  const root = await createWorkspace(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'a', build: 'b', test: 'c', start: 'd', serve: 'e' } }),
    'a/package.json': JSON.stringify({ scripts: { dev: 'nested' } }),
    'b/package.json': JSON.stringify({ scripts: { dev: 'nested' } }),
    'go/go.mod': 'module example.com/demo\n',
    'go/main.go': 'package main\nfunc main() {}\n',
    'go/cmd/api/main.go': 'package main\nfunc main() {}\n',
  })

  const defaults = await scanProject(root, {
    maxDepth: -1,
    maxProjects: 1.5,
    maxSuggestions: Number.NaN,
    maxDirs: null,
    maxManifestBytes: 0,
  })
  await assertScanInvariants(defaults, root)
  assert.equal(defaults.limits.maxManifestBytes, DEFAULT_LIMITS.maxManifestBytes)

  const suggestionCap = await scanProject(root, { maxSuggestions: 2 })
  await assertScanInvariants(suggestionCap, root, { maxSuggestions: 2 })
  assert.equal(suggestionCap.suggestions.length, 2)
  assert.equal(suggestionCap.truncated, true)

  const projectCap = await scanProject(root, { maxProjects: 1 })
  await assertScanInvariants(projectCap, root, { maxProjects: 1 })
  assert.ok(projectCap.suggestions.every((item) => item.source.startsWith('package.json')))
  assert.equal(projectCap.truncated, true)

  const depthCap = await scanProject(root, { maxDepth: 0 })
  await assertScanInvariants(depthCap, root, { maxDepth: 0 })
  assert.ok(depthCap.suggestions.every((item) => item.options.cwd === null))
  assert.equal(depthCap.truncated, true)

  const dirCap = await scanProject(root, { maxDirs: 1 })
  await assertScanInvariants(dirCap, root, { maxDirs: 1 })
  assert.ok(dirCap.suggestions.every((item) => item.options.cwd === null))
  assert.equal(dirCap.truncated, true)

  const zeroProjects = await scanProject(root, { maxProjects: 0 })
  await assertScanInvariants(zeroProjects, root, { maxProjects: 0 })
  assert.deepEqual(zeroProjects.suggestions, [])

  const manifestRoot = await createWorkspace(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'x' } }),
  })
  const manifestCap = await scanProject(manifestRoot, { maxManifestBytes: 5 })
  await assertScanInvariants(manifestCap, manifestRoot, { maxManifestBytes: 5 })
  assert.deepEqual(manifestCap.suggestions, [])
  assert.ok(manifestCap.diagnostics.oversizedManifests >= 1)
})

test('annotateSuggestions 同输入幂等并标注存在性', async (t) => {
  const root = await createWorkspace(t, {
    'package.json': JSON.stringify({ scripts: { dev: 'vite', build: 'vite build', start: 'vite' } }),
    'go/go.mod': 'module example.com/demo\n',
    'go/main.go': 'package main\nfunc main() {}\n',
    'crate/Cargo.toml': '[package]\nname = "demo"\n',
    'crate/src/main.rs': 'fn main() {}\n',
  })
  const result = await scanProject(root)
  await assertScanInvariants(result, root)
  assert.ok(result.suggestions.length >= 5)

  const configs = result.suggestions
    .filter((_, index) => index % 2 === 0)
    .map((item, index) => ({
      configId: `c${index}`,
      label: item.label,
      task: {
        taskLabel: item.label,
        command: item.command,
        args: [...item.args],
        options: { cwd: item.options.cwd, env: { ...item.options.env } },
      },
    }))
  const tasks = [
    { label: result.suggestions[0].label.toUpperCase() },
    { label: result.suggestions[1].label.toUpperCase() },
  ]
  const existingSemantics = new Set(configs.map(semanticKeyOfConfig))

  const first = annotateSuggestions({ suggestions: result.suggestions, configs, tasks })
  assert.equal(first.length, result.suggestions.length)
  for (const item of first) {
    const semantic = semanticKeyOf({
      command: item.command,
      args: item.args,
      cwd: item.options.cwd,
      env: item.options.env,
    })
    const expected = existingSemantics.has(semantic)
    assert.equal(item.existing, expected)
    assert.equal(item.selected, !expected)
  }
  assert.ok(first.some((item) => item.existing === true && item.selected === false))
  assert.ok(first.some((item) => item.existing === false && item.selected === true))
  assert.notEqual(first[1].label, result.suggestions[1].label, '同名任务应触发副本名避让')

  const second = annotateSuggestions({ suggestions: result.suggestions, configs, tasks })
  assert.deepEqual(second, first, '相同输入重复标注结果应一致')
  const third = annotateSuggestions({ suggestions: first, configs, tasks })
  assert.deepEqual(third, first, '标注结果再标注应幂等')

  const untouched = annotateSuggestions({ suggestions: result.suggestions, configs: [], tasks: [] })
  assert.ok(untouched.every((item) => item.existing === false && item.selected === true))
})

test('路径安全:工作区外符号链接与越界工程路径被忽略', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-scan-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(join(outside, 'package.json'), JSON.stringify({ scripts: { outside: 'x' } }))
  await writeFile(
    join(outside, 'pom.xml'),
    '<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>',
  )
  await writeFile(join(outside, 'escape.rs'), 'fn main() {}\n')
  await writeFile(join(outside, 'build.gradle'), "plugins { id 'org.springframework.boot' version '3.2.0' }")

  let linked = false
  const root = await createWorkspace(t, {
    'app/pom.xml': `<project><parent><relativePath>../linked/pom.xml</relativePath></parent></project>`,
    'app/src/main/java/App.java': JAVA_MAIN,
    'crate/Cargo.toml': `[package]
name = "crate"
[[bin]]
name = "escape"
path = "../linked/escape.rs"
`,
    'crate/src/main.rs': 'fn main() {}\n',
    'crate/src/bin/.keep': '',
    'gradle/settings.gradle': "include ':linked'\ninclude ':../outside'\n",
    'gradle/build.gradle': "plugins { id 'org.springframework.boot' version '3.2.0' }",
    'gradle/src/main/java/App.java': JAVA_MAIN,
  })
  try {
    await symlink(outside, join(root, 'linked'), IS_WIN32 ? 'junction' : 'dir')
    linked = true
  } catch {
    linked = false
  }
  // 不支持创建链接的平台仍验证越界 Maven/Cargo 路径被忽略
  const before = await snapshotTree(root)
  const result = await scanProject(root)
  await assertScanInvariants(result, root)
  assert.deepEqual(await snapshotTree(root), before)

  assert.equal(result.suggestions.some((item) => item.args.includes('escape')), false)
  assert.equal(result.suggestions.some((item) => item.source.includes('escape.rs')), false)
  assert.equal(
    result.suggestions.some((item) => item.options.cwd === `${WORKSPACE_FOLDER}/linked`),
    false,
  )
  assert.ok(
    result.suggestions
      .filter((item) => item.command === 'mvn')
      .every((item) => item.options.cwd !== `${WORKSPACE_FOLDER}/app`),
  )
  if (linked) {
    assert.equal(
      result.suggestions.some((item) => item.source.startsWith('linked/')),
      false,
      '指向工作区外的链接不应产生 source',
    )
    assert.equal(result.suggestions.some((item) => item.options.cwd?.includes('/linked')), false)
  }
})

test('Windows 清单名大小写行为', async (t) => {
  if (!IS_WIN32) {
    t.skip('仅 Windows 断言大小写不敏感行为')
    return
  }
  const root = await createWorkspace(t, {
    'Package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
    'maven/POM.XML':
      '<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>',
    'maven/src/main/java/App.java': JAVA_MAIN,
    'cargo/CARGO.TOML': '[package]\nname = "cargo"\n',
    'cargo/src/main.rs': 'fn main() {}\n',
    'dotnet/App.CSPROJ':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>',
  })
  const result = await scanProject(root)
  await assertScanInvariants(result, root)
  assert.deepEqual(result.summary, { node: 1, java: 1, rust: 1, dotnet: 1 })
  assert.equal(result.suggestions.find((item) => item.kind === 'node').source, 'Package.json')
  assert.equal(result.suggestions.find((item) => item.kind === 'java').source, 'maven/POM.XML')
  assert.equal(result.suggestions.find((item) => item.kind === 'rust').source, 'cargo/CARGO.TOML')
  assert.equal(result.suggestions.find((item) => item.kind === 'dotnet').source, 'dotnet/App.CSPROJ')
})

test('相对工作区根路径不会逃逸到临时目录外', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-scan-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const outsidePom = join(outside, 'pom.xml')
  const outsideRs = join(outside, 'escape.rs')
  await writeFile(
    outsidePom,
    '<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>',
  )
  await writeFile(outsideRs, 'fn main() {}\n')
  const root = await createWorkspace(t, {
    'app/pom.xml': `<project><parent><relativePath>${outsidePom.replace(/\\/g, '/')}</relativePath></parent></project>`,
    'app/src/main/java/App.java': JAVA_MAIN,
    'crate/Cargo.toml': `[package]
name = "crate"
[[bin]]
name = "escape"
path = "${outsideRs.replace(/\\/g, '/')}"
`,
    'crate/src/main.rs': 'fn main() {}\n',
    'crate/src/bin/.keep': '',
    'gradle/settings.gradle': `include ':${outside.replace(/\\/g, '/')}'\n`,
    'gradle/build.gradle': "plugins { id 'org.springframework.boot' version '3.2.0' }",
    'gradle/src/main/java/App.java': JAVA_MAIN,
  })
  const result = await scanProject(root)
  await assertScanInvariants(result, root)
  assert.equal(result.suggestions.some((item) => item.args.includes('escape')), false)
  assert.equal(
    result.suggestions.some((item) => item.options.cwd === `${WORKSPACE_FOLDER}/app` && item.command === 'mvn'),
    false,
  )
  assert.ok(
    result.suggestions.every((item) => !item.source.includes('..') && !item.source.includes('\\')),
  )
})

test('Gradle settings 自定义 projectDir 与变量 include 只接受工作区内目录', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-scan-gradle-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeTree(outside, {
    'build.gradle': "plugins { id 'org.springframework.boot' version '3.2.0' }",
    'src/main/java/App.java': JAVA_MAIN,
  })
  const root = await createWorkspace(t, {
    'settings.gradle': `def svcName = 'svc'
def svcDir = 'modules/service'
rootProject.name = 'multi'
include svcName
include ':block'
include ':outside'
include ':linked'
project(':svc').projectDir = file(svcDir)
project(':block') {
  projectDir = new File(settingsDir, 'modules/block')
}
project(':outside').projectDir = file('../outside')
project(':linked').projectDir = file('linked')
`,
    'build.gradle': `project(':svc') { apply plugin: 'org.springframework.boot' }
project(':block') { apply plugin: 'org.springframework.boot' }
project(':outside') { apply plugin: 'org.springframework.boot' }
project(':linked') { apply plugin: 'org.springframework.boot' }
`,
    'modules/service/build.gradle': '',
    'modules/service/src/main/java/com/example/Svc.java': JAVA_MAIN,
    'modules/block/build.gradle': '',
    'modules/block/src/main/java/com/example/Block.java': JAVA_MAIN,
    'modules/ignored/build.gradle': "plugins { id 'org.springframework.boot' version '3.2.0' }",
    'modules/ignored/src/main/java/com/example/Ignored.java': JAVA_MAIN,
  })
  try {
    await symlink(outside, join(root, 'linked'), IS_WIN32 ? 'junction' : 'dir')
  } catch {
    // 不支持创建链接的平台只验证越界 projectDir
  }
  const before = await snapshotTree(root)
  const result = await scanProject(root)
  await assertScanInvariants(result, root)
  assert.deepEqual(await snapshotTree(root), before)

  assert.deepEqual(result.summary, { java: 2 })
  const cwds = result.suggestions.map((item) => item.options.cwd).sort()
  assert.deepEqual(cwds, [
    `${WORKSPACE_FOLDER}/modules/block`,
    `${WORKSPACE_FOLDER}/modules/service`,
  ])
  for (const suggestion of result.suggestions) {
    assert.equal(suggestion.command, 'gradle')
    assert.deepEqual(suggestion.args, ['-q', 'bootRun'])
  }
  assert.equal(
    result.suggestions.some((item) => item.options.cwd === `${WORKSPACE_FOLDER}/modules/ignored`),
    false,
  )
  assert.equal(result.suggestions.some((item) => item.source.startsWith('linked/')), false)
  assert.equal(result.suggestions.some((item) => item.options.cwd?.includes('/linked')), false)
})

test('Directory.Build.props 显式 Import 链、循环、越界与预算', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-scan-dotnet-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeTree(outside, { 'Type.props': DOTNET_EXE_PROPS })
  const outsideProps = join(outside, 'Type.props').replace(/\\/g, '/')
  const files = {
    'imported/Directory.Build.props':
      '<Project><Import Project="$(MSBuildThisFileDirectory)shared/Common.props" /></Project>',
    'imported/shared/Common.props': DOTNET_EXE_PROPS,
    'imported/app/App.csproj': DOTNET_SDK_PROJECT,
    'chained/Directory.Build.props': '<Project><Import Project="props/a.props" /></Project>',
    'chained/props/a.props':
      '<Project><Import Project="$(MSBuildThisFileDirectory)b.props" /></Project>',
    'chained/props/b.props': DOTNET_EXE_PROPS,
    'chained/app/App.csproj': DOTNET_SDK_PROJECT,
    'cycle/Directory.Build.props': '<Project><Import Project="props/a.props" /></Project>',
    'cycle/props/a.props': '<Project><Import Project="../Directory.Build.props" /></Project>',
    'cycle/app/App.csproj': DOTNET_SDK_PROJECT,
    'own/Directory.Build.props': '<Project><Import Project="type.props" /></Project>',
    'own/type.props': DOTNET_EXE_PROPS,
    'own/app/App.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Library</OutputType></PropertyGroup></Project>',
    'escape/Directory.Build.props': `<Project><Import Project="${outsideProps}" /></Project>`,
    'escape/app/App.csproj': DOTNET_SDK_PROJECT,
    'escape-link/Directory.Build.props':
      '<Project><Import Project="$(MSBuildThisFileDirectory)linked/Type.props" /></Project>',
    'escape-link/app/App.csproj': DOTNET_SDK_PROJECT,
    'deep/Directory.Build.props': '<Project><Import Project="props/p1.props" /></Project>',
    'deep/props/p1.props': '<Project><Import Project="p2.props" /></Project>',
    'deep/props/p2.props': '<Project><Import Project="p3.props" /></Project>',
    'deep/props/p3.props': '<Project><Import Project="p4.props" /></Project>',
    'deep/props/p4.props': '<Project><Import Project="p5.props" /></Project>',
    'deep/props/p5.props': '<Project><Import Project="p6.props" /></Project>',
    'deep/props/p6.props': '<Project><Import Project="p7.props" /></Project>',
    'deep/props/p7.props': '<Project><Import Project="p8.props" /></Project>',
    'deep/props/p8.props': '<Project><Import Project="p9.props" /></Project>',
    'deep/props/p9.props': DOTNET_EXE_PROPS,
    'deep/app/App.csproj': DOTNET_SDK_PROJECT,
  }
  const manyImports = Array.from(
    { length: DOTNET_IMPORT_SCAN_FILES + 1 },
    (_, index) => `<Import Project="missing-${index}.props" />`,
  ).join('')
  files['many/Directory.Build.props'] = `<Project>${manyImports}</Project>`
  files['many/app/App.csproj'] = DOTNET_SDK_PROJECT
  const root = await createWorkspace(t, files)
  try {
    await symlink(outside, join(root, 'escape-link', 'linked'), IS_WIN32 ? 'junction' : 'dir')
  } catch {
    // 链接不可用时导入路径本身不存在,同样不产生建议
  }
  const before = await snapshotTree(root)
  const result = await scanProject(root)
  await assertScanInvariants(result, root)
  assert.deepEqual(await snapshotTree(root), before)

  assert.deepEqual(result.summary, { dotnet: 2 })
  assert.deepEqual(
    result.suggestions.map((item) => item.options.cwd).sort(),
    [`${WORKSPACE_FOLDER}/chained/app`, `${WORKSPACE_FOLDER}/imported/app`],
  )
  assert.ok(result.suggestions.every((item) => item.command === 'dotnet'))
  for (const blocked of ['cycle', 'own', 'escape', 'escape-link', 'deep', 'many']) {
    assert.equal(
      result.suggestions.some((item) => item.options.cwd?.startsWith(`${WORKSPACE_FOLDER}/${blocked}/`)),
      false,
      `${blocked} 不应产生建议`,
    )
  }
  assert.equal(result.truncated, false, 'Import 预算耗尽不应置 truncated')
  assert.equal(result.diagnostics.incompleteEntryProbes, 2)
})

test('Maven exec 仅识别有效 mainClass 且过滤 pluginManagement 与 profile', async (t) => {
  const execPlugin = (mainClass) => `<plugin>
    <groupId>org.codehaus.mojo</groupId>
    <artifactId>exec-maven-plugin</artifactId>
    <version>3.1.0</version>
    <configuration><mainClass>${mainClass}</mainClass></configuration>
  </plugin>`
  const springPlugin = '<plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin>'
  const pom = (body) => `<project>${body}</project>`
  const files = {
    'valid/pom.xml': pom(`<build><plugins>${execPlugin('com.example.App')}</plugins></build>`),
    'invalid-main/pom.xml': pom(`<build><plugins>${execPlugin('com.example.App; rm -rf /')}</plugins></build>`),
    'invalid-main2/pom.xml': pom(`<build><plugins>${execPlugin('com/example/App')}</plugins></build>`),
    'plugin-management/pom.xml': pom(
      `<build><pluginManagement><plugins>${execPlugin('com.example.App')}</plugins></pluginManagement></build>`,
    ),
    'profile/pom.xml': pom(
      `<profiles><profile><build><plugins>${execPlugin('com.example.App')}</plugins></build></profile></profiles>`,
    ),
    'spring-profile/pom.xml': pom(
      `<profiles><profile><build><plugins>${springPlugin}</plugins></build></profile></profiles>`,
    ),
    'spring-control/pom.xml': pom(`<build><plugins>${springPlugin}</plugins></build>`),
    'exec-in-executions/pom.xml': pom(
      `<build><plugins><plugin>
        <artifactId>exec-maven-plugin</artifactId>
        <executions><execution><id>run</id><configuration><mainClass>com.example.App</mainClass></configuration></execution></executions>
      </plugin></plugins></build>`,
    ),
    'nested-artifact/pom.xml': pom(
      `<build><plugins><plugin>
        <artifactId>maven-compiler-plugin</artifactId>
        <configuration><mainClass>com.example.App</mainClass></configuration>
        <dependencies><dependency><artifactId>exec-maven-plugin</artifactId></dependency></dependencies>
      </plugin></plugins></build>`,
    ),
    'packaging-pom/pom.xml': pom(
      `<packaging>pom</packaging><build><plugins>${execPlugin('com.example.App')}</plugins></build>`,
    ),
  }
  for (const dir of Object.keys(files).map((key) => key.slice(0, key.indexOf('/')))) {
    files[`${dir}/src/main/java/App.java`] = JAVA_MAIN
  }
  const root = await createWorkspace(t, files)
  const result = await scanProject(root)
  await assertScanInvariants(result, root)

  assert.deepEqual(result.summary, { java: 2 })
  const valid = result.suggestions.find((item) => item.options.cwd === `${WORKSPACE_FOLDER}/valid`)
  assert.deepEqual(valid.args, [
    '-q',
    'compile',
    'exec:java',
    '-Dexec.mainClass=com.example.App',
  ])
  const spring = result.suggestions.find(
    (item) => item.options.cwd === `${WORKSPACE_FOLDER}/spring-control`,
  )
  assert.deepEqual(spring.args, ['-q', 'spring-boot:run'])
  assert.deepEqual(
    result.suggestions.map((item) => item.options.cwd).sort(),
    [`${WORKSPACE_FOLDER}/spring-control`, `${WORKSPACE_FOLDER}/valid`],
  )
})

test('Scala 多模块仅带 main 的模块生成运行建议', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-scan-scala-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeTree(outside, {
    'src/main/scala/Main.scala': 'object Outside { def main(args: Array[String]): Unit = {} }\n',
  })
  const outsidePath = outside.replace(/\\/g, '/')
  const root = await createWorkspace(t, {
    'multi/build.sbt': `name := "multi"
lazy val core = project.in(file("modules/core"))
val empty = Project("empty", file("modules/empty"))
lazy val annotated = project.in(file("modules/annotated"))
lazy val jvm = project.in(file("modules/jvm"))
lazy val fake = project.in(file("modules/fake"))
lazy val escaped = project.in(file("${outsidePath}"))
lazy val linked = project.in(file("linked"))
`,
    'multi/modules/core/src/main/scala/Main.scala':
      'object Main { def main(args: Array[String]): Unit = {} }\n',
    'multi/modules/empty/src/main/scala/Lib.scala': 'object Lib\n',
    'multi/modules/annotated/src/main/scala/Run.scala': '@main def run(): Unit = ()\n',
    'multi/modules/jvm/src/main/java/Main.java': JAVA_MAIN,
    'multi/modules/fake/src/main/scala/Fake.scala':
      'object Fake { val s = "def main(args: Array[String]) = {}" }\n',
  })
  try {
    await symlink(outside, join(root, 'multi', 'linked'), IS_WIN32 ? 'junction' : 'dir')
  } catch {
    // 链接不可用时该模块目录不存在,同样不产生建议
  }
  const result = await scanProject(root)
  await assertScanInvariants(result, root)

  assert.deepEqual(result.summary, { scala: 3 })
  assert.deepEqual(
    result.suggestions.map((item) => item.args).sort(),
    [
      ['-q', 'annotated/run'],
      ['-q', 'core/run'],
      ['-q', 'jvm/run'],
    ].sort(),
  )
  assert.ok(
    result.suggestions.every(
      (item) =>
        item.command === 'sbt'
        && item.options.cwd === `${WORKSPACE_FOLDER}/multi`
        && item.source === 'multi/build.sbt',
    ),
  )
  assert.equal(
    result.suggestions.some((item) => item.args.some((arg) => arg.includes('escaped') || arg.includes('linked'))),
    false,
  )
})

test('Java 主入口探测:字符串伪 main 不命中且预算不完整仅计入 diagnostics', async (t) => {
  const fakeRoot = await createWorkspace(t, {
    'fake/pom.xml': SPRING_BOOT_POM,
    'fake/src/main/java/Fake.java':
      'class Fake {\n  String main = "public static void main(String[] args) {}";\n  // public static void main(String[] args) {}\n}\n',
    'fake/src/main/groovy/Fake.groovy':
      'class Fake { String s = "def main(args) {}" }\n// def main(args) {}\n',
    'real/pom.xml': SPRING_BOOT_POM,
    'real/src/main/java/Real.java':
      'class Real {\n  String fake = "public static void main(String[] args) {}";\n  public static void main(String[] args) {}\n}\n',
  })
  const fakeResult = await scanProject(fakeRoot)
  await assertScanInvariants(fakeResult, fakeRoot)
  assert.deepEqual(fakeResult.summary, { java: 1 })
  assert.equal(fakeResult.suggestions[0].options.cwd, `${WORKSPACE_FOLDER}/real`)
  assert.equal(fakeResult.truncated, false)

  const hugeRoot = await createWorkspace(t, {
    'huge/pom.xml': SPRING_BOOT_POM,
    'huge/src/main/java/AHuge.java':
      `class Huge {\n${'x'.repeat(JAVA_MAIN_SCAN_BYTES)}\npublic static void main(String[] args) {}\n}\n`,
    'huge/src/main/java/ZReal.java': JAVA_MAIN,
  })
  const hugeResult = await scanProject(hugeRoot)
  await assertScanInvariants(hugeResult, hugeRoot)
  assert.deepEqual(hugeResult.summary, { java: 1 })
  assert.equal(hugeResult.suggestions[0].options.cwd, `${WORKSPACE_FOLDER}/huge`)
  assert.equal(hugeResult.truncated, false)
  assert.deepEqual(hugeResult.diagnostics, {
    incompleteEntryProbes: 0,
    unreadableDirs: 0,
    unreadableManifests: 0,
    oversizedManifests: 0,
  })

  const budgetFiles = {
    'budget/pom.xml': SPRING_BOOT_POM,
    'budget/src/main/java/ZMain.java': JAVA_MAIN,
  }
  for (let index = 0; index < JAVA_MAIN_SCAN_FILES; index += 1) {
    budgetFiles[`budget/src/main/java/A${String(index).padStart(3, '0')}.java`] = 'class Filler {}\n'
  }
  const budgetRoot = await createWorkspace(t, budgetFiles)
  const budgetResult = await scanProject(budgetRoot)
  await assertScanInvariants(budgetResult, budgetRoot)
  assert.deepEqual(budgetResult.suggestions, [])
  assert.equal(budgetResult.truncated, false)
  assert.equal(budgetResult.diagnostics.incompleteEntryProbes, 1)
})
